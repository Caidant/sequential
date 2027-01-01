import { createServer, type Server } from "node:http";
import { type AddressInfo } from "node:net";
import { SignJWT } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { uploadFile as uploadFromBrowser } from "@/files";
import { defineEvent, defineProjection, newSequential, type FileData } from "@/index";
import { withConfig } from "@/sequential/config";
import type { SequentialConfig } from "@/sequential/configTypes";
import { migrate } from "@/sequential/db/migration";
import {
    isDatabaseDoesNotExistError,
    lockEventLogShared,
    runInTransaction,
} from "@/sequential/db/postgres";
import { createDataTables } from "@/sequential/deploy/dataTables";
import { promote } from "@/sequential/deploySchema";
import { ensureTenant } from "@/sequential/events/tenant";
import { storeSchema } from "@/sequential/persistence/schema";
import { validateSchema } from "@/sequential/validate/schema";
import { CHUNK_SIZE } from "./handler";

const root = { superuser: true } as const;
const tenantId = "test_files";
const otherTenantId = "test_files_other";
const tenantDb = `s_${tenantId}`;
const deploymentId = "test-files";
const jwtSecret = "a-jwt-secret-which-is-long-enough-for-hs256";

const profileSet = defineEvent({
    name: "FilesProfileSet",
    payloadFields: { userId: "ID", avatar: "ID|Null", cv: "ID" },
});
const attached = defineEvent({
    name: "FilesAttached",
    payloadFields: { userId: "ID", first: "ID", second: "ID|Null" },
});
const posted = defineEvent({
    name: "FilesPosted",
    payloadFields: { postId: "ID", userId: "ID" },
});

const users = defineProjection([profileSet, attached], {
    name: "fileUsers",
    dataTableName: "file_users",
    fields: {
        avatar: "File|Null",
        cv: "File|Null",
        attachments: { elementType: { data: { file: "File" } } },
    },
    index: ["avatar"],
    upsert: { FilesProfileSet: "userId", FilesAttached: "userId" },
    logic: (event, current) =>
        event.name === "FilesProfileSet"
            ? {
                  avatar: event.payloadFields.avatar,
                  cv: event.payloadFields.cv,
                  attachments: current?.attachments ?? [],
              }
            : {
                  avatar: current?.avatar ?? null,
                  cv: current?.cv ?? null,
                  attachments: [event.payloadFields.first, event.payloadFields.second]
                      .filter(file => file !== null)
                      .map(file => ({ file })),
              },
});
const posts = defineProjection([posted], {
    name: "filePosts",
    dataTableName: "file_posts",
    fields: { author: { projection: "fileUsers" } },
    upsert: { FilesPosted: "postId" },
    logic: event => ({ author: event.payloadFields.userId }),
});

const events = [profileSet, attached, posted];
const projections = [users, posts];
const schema = { events, projections };

// An S3 which keeps the objects in memory. Tests can let requests fail.
const objects = new Map<string, Buffer>();
let intercept: (method: string, key: string) => number | void;
let requests: { method: string; key: string }[];
let server: Server;
let endpoint: string;

function startS3() {
    server = createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on("data", chunk => chunks.push(chunk as Buffer));
        request.on("end", () => {
            const method = request.method!;
            const key = decodeURIComponent(request.url!.replace(/^\/test-bucket\//, ""));
            requests.push({ method, key });
            const status = intercept(method, key);
            const object = objects.get(key);
            const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? "");

            if (status) {
                response.writeHead(status).end();
            } else if (method === "PUT") {
                objects.set(key, Buffer.concat(chunks));
                response.writeHead(200).end();
            } else if (method === "DELETE") {
                objects.delete(key);
                response.writeHead(204).end();
            } else if (!object) {
                response.writeHead(404).end();
            } else if (range) {
                const [start, end] = [Number(range[1]), Number(range[2])];
                if (start >= object.length) {
                    response.writeHead(416).end();
                } else {
                    response
                        .writeHead(206, {
                            "content-range": `bytes ${start}-${end}/${object.length}`,
                        })
                        .end(object.subarray(start, end + 1));
                }
            } else {
                response.writeHead(200, { "content-length": object.length }).end(object);
            }
        });
    });

    return new Promise<void>(resolve => {
        server.listen(0, "127.0.0.1", () => {
            endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
            resolve();
        });
    });
}

function config(files: SequentialConfig["files"] = {}): SequentialConfig {
    return {
        database: { url: process.env.DATABASE_URL },
        auth: { jwtSecret },
        deployments: { id: "test-files-publisher" },
        secrets: {
            deploy: "deploy-secret-which-is-long-enough",
            cron: "cron-secret-which-is-long-enough!!",
            files: "files-secret-which-is-long-enough!",
        },
        files: {
            s3: {
                bucket: "test-bucket",
                region: "eu-central-1",
                accessKeyId: "key",
                secretAccessKey: "secret",
                endpoint,
                prefix: "tests/",
            },
            ...files,
        },
    };
}

const instance = (value: SequentialConfig = config()) =>
    newSequential(events, projections, [], value);
let sq: ReturnType<typeof instance>;

const run = <T>(callback: () => Promise<T>) => withConfig(config(), callback);
const query = (sql: string, values: unknown[] = []) =>
    run(() => runInTransaction(tenantDb, async db => (await db.query(sql, values)).rows));

const bytes = (value: string) => new TextEncoder().encode(value);
const upload = (content: string, name = "notes.txt", mimeType = "text/plain") =>
    sq.uploadFile(tenantId, root, { name, mimeType, public: true, data: bytes(content) });
const setProfile = (avatar: string | null, cv = "none") =>
    sq.publishEvent(tenantId, root, {
        name: "FilesProfileSet",
        payloadFields: { userId: "u1", avatar, cv },
    });
const attach = (first: string, second: string | null = null) =>
    sq.publishEvent(tenantId, root, {
        name: "FilesAttached",
        payloadFields: { userId: "u1", first, second },
    });
const readUser = () => sq.getById(tenantId, root, "fileUsers", "u1");
const fileObjects = () => [...objects.keys()].sort();

async function avatarOf(id: string) {
    await setProfile(id);
    return (await readUser())!.avatar!;
}

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="30" height="20"/>`;

async function cleanUp() {
    await run(() =>
        runInTransaction("sequential", async db => {
            await db.query("DELETE FROM deployment WHERE id = $1;", [deploymentId]);
            for (const id of [tenantId, otherTenantId]) {
                await db.query("DELETE FROM projection_deployment_done WHERE tenant_id = $1;", [
                    id,
                ]);
                await db.query("DELETE FROM tenant WHERE id = $1;", [id]);
            }
        })
    );
}

beforeAll(async () => {
    await startS3();
    await run(migrate);
});

beforeEach(async () => {
    objects.clear();
    requests = [];
    intercept = () => undefined;
    sq = instance();
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    await cleanUp();

    for (const id of [tenantId, otherTenantId]) {
        await run(() => ensureTenant(id));
        await run(() =>
            runInTransaction(`s_${id}`, db =>
                db.query(
                    `DROP TABLE IF EXISTS file_users, file_posts, event, projection_progress,
                        projection_gdpr_event, event_archive, event_archive_gdpr,
                        event_archive_rewrite, sequential_file, sequential_file_blob,
                        sequential_file_upload;`
                )
            )
        );
    }

    await run(() =>
        runInTransaction("sequential", async db => {
            await createDataTables(db, schema);
            await storeSchema(db, schema, deploymentId, "http://localhost/unused");
            // publishes of the tests are not sent to it
            await db.query(
                "UPDATE deployment SET webhook_url = NULL, superseded = FALSE WHERE id = $1;",
                [deploymentId]
            );
            for (const id of [tenantId, otherTenantId]) {
                for (const projection of projections) {
                    await db.query(
                        "INSERT INTO projection_deployment_done (data_table_name, tenant_id) VALUES ($1, $2) ON CONFLICT DO NOTHING;",
                        [projection.dataTableName, id]
                    );
                }
            }
        })
    );

    return () => vi.restoreAllMocks();
});

afterAll(async () => {
    await cleanUp();
    server.close();
});

vi.mock("@/sequential/events/webhook", () => ({ sendWebhooks: async () => undefined }));

describe("uploading", () => {
    it("stores the content in the folder of the tenant and returns an id", async () => {
        const id = await upload("hello");

        expect(id).toMatch(/^[0-9a-f-]{36}$/);
        expect(fileObjects()).toEqual([
            expect.stringMatching(new RegExp(`^tests/${tenantId}/files/[0-9a-f]{16}-5$`)),
        ]);
        expect(objects.get(fileObjects()[0]!)?.toString()).toBe("hello");
    });

    it("returns the same id for the same file, and stores it once", async () => {
        const first = await upload("hello");
        const second = await upload("hello");

        expect(second).toBe(first);
        expect(requests.filter(r => r.method === "PUT")).toHaveLength(1);
    });

    it("stores the content once for files with different names", async () => {
        const first = await upload("hello", "a.txt");
        const second = await upload("hello", "b.txt");

        expect(second).not.toBe(first);
        expect(objects.size).toBe(1);
    });

    it("stores it once if it is uploaded several times at once", async () => {
        const ids = await Promise.all(Array.from({ length: 5 }, () => upload("hello")));

        expect(new Set(ids).size).toBe(1);
        expect(requests.filter(r => r.method === "PUT")).toHaveLength(1);
    });

    it("stores it per tenant", async () => {
        await upload("hello");
        await sq.uploadFile(otherTenantId, root, {
            name: "notes.txt",
            public: true,
            data: bytes("hello"),
        });

        expect(fileObjects()).toEqual([
            expect.stringContaining(`tests/${tenantId}/files/`),
            expect.stringContaining(`tests/${otherTenantId}/files/`),
        ]);
    });

    it("restores content which has disappeared from the storage", async () => {
        await upload("hello");
        objects.clear();

        await upload("hello");

        expect(objects.size).toBe(1);
    });

    it("does not hand out stored content which differs despite the same hash", async () => {
        await upload("hello");
        objects.set(fileObjects()[0]!, Buffer.from("evil!"));

        await expect(upload("hello", "other.txt")).rejects.toThrow("same hash");
    });

    it("returns no id if the storage fails", async () => {
        intercept = method => (method === "PUT" ? 403 : undefined);

        await expect(upload("hello")).rejects.toThrow("status 403");

        expect(await query("SELECT id FROM sequential_file;")).toEqual([]);
    });

    it("creates the tenant on its first upload", async () => {
        const fresh = `${tenantId}_new`;
        const forget = () =>
            run(() =>
                runInTransaction("sequential", async db => {
                    await db.query("DELETE FROM projection_deployment_done WHERE tenant_id = $1;", [
                        fresh,
                    ]);
                    await db.query("DELETE FROM tenant WHERE id = $1;", [fresh]);
                })
            );
        await forget();
        // its database is left over from earlier runs
        await run(() =>
            runInTransaction(`s_${fresh}`, db =>
                db.query(
                    "DROP TABLE IF EXISTS sequential_file, sequential_file_blob, sequential_file_upload;"
                )
            )
        ).catch((error: unknown) => {
            if (!isDatabaseDoesNotExistError(error)) {
                throw error;
            }
        });

        try {
            await expect(
                sq.uploadFile(fresh, root, { name: "a", public: true, data: bytes("a") })
            ).resolves.toBeTypeOf("string");
        } finally {
            await forget();
        }
    });

    it.each(["", "a\nb", "x".repeat(256)])("rejects the name %j", async name => {
        await expect(upload("hello", name)).rejects.toThrow("needs a name");
        expect(objects.size).toBe(0);
    });

    it("rejects files which are too large", async () => {
        sq = instance(config({ maxSizeMb: 1 / 1024 }));

        await expect(upload("x".repeat(1025))).rejects.toThrow(
            "larger than the allowed 1024 bytes"
        );
        await expect(upload("x".repeat(1024))).resolves.toBeTypeOf("string");
    });

    it("only lets superusers upload without configured scopes", async () => {
        await expect(
            sq.uploadFile(
                tenantId,
                { scopes: ["files:write"] },
                { name: "a", public: true, data: bytes("a") }
            )
        ).rejects.toThrow("not allowed to upload");
        expect(requests).toEqual([]);
    });

    it("lets callers with a configured scope upload", async () => {
        sq = instance(config({ permissions: { upload: ["files:write"] } }));
        const file = { name: "a", public: true as const, data: bytes("a") };

        await expect(
            sq.uploadFile(tenantId, { scopes: ["files:write"] }, file)
        ).resolves.toBeTypeOf("string");
        await expect(sq.uploadFile(tenantId, { scopes: ["other"] }, file)).rejects.toThrow(
            "not allowed"
        );
    });

    it("uses the storage of the archive if the files have none of their own", async () => {
        const { files, ...rest } = config();
        sq = instance({ ...rest, archive: { s3: { ...files!.s3, prefix: "shared/" } } });

        await upload("hello");

        expect(fileObjects()).toEqual([expect.stringMatching(`^shared/${tenantId}/files/`)]);
    });

    it("names the missing setting without a storage", async () => {
        sq = instance({ ...config(), files: {} });

        await expect(upload("hello")).rejects.toThrow("the config `files.s3.bucket` is required");
    });
});

describe("who can see an upload", () => {
    const missing = "a file needs `scopes` or `public: true`";
    // what types reject, but plain JavaScript and values which are not checked do not
    const undecided: [string, object, string][] = [
        ["nothing", {}, missing],
        ["undefined scopes", { scopes: undefined }, missing],
        // e.g. all scopes were filtered out: it must not become public by that
        ["no scopes", { scopes: [] }, missing],
        ["public: false", { public: false }, missing],
        ["public: false and no scopes", { public: false, scopes: [] }, missing],
        ["both", { public: true, scopes: ["hr"] }, "not both"],
        ["something else as public", { public: "yes" }, "`public` has to be true"],
    ];
    const headers = { "content-type": "application/octet-stream" };
    const context = { resolveContext: () => ({ tenantId, caller: root }) };
    const post = (path: string, body: string, type?: string) =>
        sq.handleFiles(
            new Request(`http://app.test/files/${path}`, {
                method: "POST",
                headers: type ? { "content-type": type } : headers,
                body,
            }),
            context
        );

    it.each(undecided)("has to be decided on the server: %s", async (_, access, message) => {
        await expect(
            sq.uploadFile(tenantId, root, { name: "a", data: bytes("a"), ...access } as never)
        ).rejects.toThrow(message);
        expect(requests).toEqual([]);
    });

    it.each(undecided)("has to be decided in the browser: %s", async (_, access, message) => {
        const send = vi.fn();
        vi.stubGlobal("fetch", send);

        try {
            for (const size of [5, CHUNK_SIZE + 1]) {
                await expect(
                    uploadFromBrowser(new File([Buffer.alloc(size)], "a"), access as never)
                ).rejects.toThrow(message);
            }
            await expect(
                (uploadFromBrowser as unknown as (file: File) => Promise<string>)(
                    new File(["a"], "a")
                )
            ).rejects.toThrow(missing);
        } finally {
            vi.unstubAllGlobals();
        }
        // before the content is sent
        expect(send).not.toHaveBeenCalled();
    });

    it.each(undecided)("has to be decided for chunks: %s", async (_, access, message) => {
        const response = await post(
            "upload/chunked",
            JSON.stringify({ name: "a", size: 5, ...access }),
            "application/json"
        );

        expect(response.status).toBe(400);
        expect(((await response.json()) as { error: string }).error).toContain(message);
    });

    it.each([
        ["", missing],
        ["&public=false", "`public` has to be true"],
        ["&public=", "`public` has to be true"],
        ["&public=true&scope=hr", "not both"],
        ["&scope=", "list of non-empty strings"],
    ])("has to be decided in the url: '%s'", async (params, message) => {
        const response = await post(`upload?name=a${params}`, "hello");

        expect(response.status).toBe(400);
        expect(((await response.json()) as { error: string }).error).toContain(message);
        expect(requests).toEqual([]);
    });

    it("is required by the types", () => {
        const file = { name: "a", data: bytes("a") };
        type Upload = Parameters<typeof sq.uploadFile>[2];
        type Options = Parameters<typeof uploadFromBrowser>[1];

        expectTypeOf({ ...file, public: true as const }).toExtend<Upload>();
        expectTypeOf({ ...file, scopes: ["hr"] }).toExtend<Upload>();
        expectTypeOf(file).not.toExtend<Upload>();
        expectTypeOf({ ...file, public: true as const, scopes: ["hr"] }).not.toExtend<Upload>();
        expectTypeOf<{ public: true }>().toExtend<Options>();
        expectTypeOf<object>().not.toExtend<Options>();
        expectTypeOf<undefined>().not.toExtend<Options>();
    });

    it("keeps files which were uploaded without a decision public", async () => {
        const id = await upload(svg, "logo.svg");
        // as an earlier version stored it
        expect(await query("SELECT scopes FROM sequential_file;")).toEqual([{ scopes: [] }]);

        const { url } = await avatarOf(id);
        expect((await sq.handleFiles(new Request(`http://app.test${url}`))).status).toBe(200);
    });
});

describe("reading file fields", () => {
    it("returns the file with name, type, size and urls", async () => {
        const id = await upload("hello");

        expect(await avatarOf(id)).toEqual({
            id,
            name: "notes.txt",
            mimeType: "text/plain",
            size: 5,
            scopes: [],
            url: expect.stringMatching(
                `^/.well-known/sequential/files/embed/${tenantId}\\.${id}\\.`
            ),
            downloadUrl: expect.stringMatching(
                `^/.well-known/sequential/files/download/${tenantId}\\.${id}\\.`
            ),
        });
    });

    it("returns the measurements of images, and recognizes them by their content", async () => {
        const id = await upload(svg, "logo", "text/plain");

        expect(await avatarOf(id)).toMatchObject({
            mimeType: "image/svg+xml",
            measurements: { width: 30, height: 20 },
        });
    });

    it("returns the same urls on every read", async () => {
        await setProfile(await upload("hello"));

        expect(await readUser()).toEqual(await readUser());
    });

    it("resolves files inside of arrays and objects", async () => {
        await attach(await upload("one", "1.txt"), await upload("two", "2.txt"));

        expect((await readUser())!.attachments).toEqual([
            { file: expect.objectContaining({ name: "1.txt" }) },
            { file: expect.objectContaining({ name: "2.txt" }) },
        ]);
    });

    it("resolves files of included rows", async () => {
        await setProfile(await upload("hello"));
        await sq.publishEvent(tenantId, root, {
            name: "FilesPosted",
            payloadFields: { postId: "p1", userId: "u1" },
        });

        const post = await sq.getById(tenantId, root, "filePosts", "p1", { include: "author" });

        expect(post!.author.avatar).toMatchObject({ name: "notes.txt" });
    });

    it("resolves files in pages, lists and commands", async () => {
        const id = await upload("hello");
        await setProfile(id);
        const expected = [expect.objectContaining({ avatar: expect.objectContaining({ id }) })];

        expect((await sq.getPaginated(tenantId, root, "fileUsers")).data).toEqual(expected);
        expect(await sq.getAll(tenantId, root, "fileUsers")).toEqual(expected);
        await sq.command(tenantId, root, async scope => {
            expect((await scope.getById("fileUsers", "u1"))!.avatar).toEqual(
                expect.objectContaining({ id, url: expect.stringContaining(tenantId) })
            );
        });
    });

    it("filters by the id of the file", async () => {
        const id = await upload("hello");
        await setProfile(id);

        const found = await sq.getAll(tenantId, root, "fileUsers", {
            filter: { avatar: { eq: id } },
        });

        expect(found).toHaveLength(1);
    });

    it("gives the logic of a projection the stored ids, not the files", async () => {
        const id = await upload("hello");
        await setProfile(id);
        // keeps `avatar` from the current value
        await attach(await upload("other", "other.txt"));

        expect(await query("SELECT avatar FROM file_users;")).toEqual([{ avatar: id }]);
    });

    it("returns null for an id without a file", async () => {
        await setProfile("unknown");

        expect((await readUser())!.avatar).toBeNull();

        await upload("hello");
        expect((await readUser())!.avatar).toBeNull();
    });

    it("does not resolve the file of another tenant", async () => {
        const id = await sq.uploadFile(otherTenantId, root, {
            name: "a",
            public: true,
            data: bytes("a"),
        });
        await upload("something");
        await setProfile(id);

        expect((await readUser())!.avatar).toBeNull();
    });

    it("needs the secret for the urls", async () => {
        await setProfile(await upload("hello"));
        sq = instance({ ...config(), secrets: {} });

        await expect(readUser()).rejects.toThrow("the config `secrets.files` is required");
    });

    it("types file fields as the file or null, and as the id in the logic", () => {
        type Read = NonNullable<Awaited<ReturnType<typeof readUser>>>;

        expectTypeOf<Read["avatar"]>().toEqualTypeOf<FileData | null>();
        expectTypeOf<Read["attachments"][number]["file"]>().toEqualTypeOf<FileData | null>();
        expectTypeOf<NonNullable<Parameters<typeof users.logic>[1]>["avatar"]>().toEqualTypeOf<
            string | null
        >();
    });

    it("cannot restrict rows by a file field", async () => {
        const restricted = {
            events,
            projections: [
                { ...users, permissions: { restrict: [{ claim: "sub", matchesField: "avatar" }] } },
            ],
        };

        await expect(
            run(() => runInTransaction("sequential", db => validateSchema(db, restricted)))
        ).rejects.toThrow("avatar");
    });
});

describe("the files route", () => {
    const base = "http://app.test/.well-known/sequential/files";
    const token = (claims: object = { superuser: true }) =>
        new SignJWT({ tenantId, ...claims })
            .setProtectedHeader({ alg: "HS256" })
            .setExpirationTime("1h")
            .sign(new TextEncoder().encode(jwtSecret));

    async function call(
        path: string,
        init: { method?: string; type?: string; body?: BodyInit; claims?: object } = {}
    ) {
        return await sq.handleFiles(
            new Request(`${base}/${path}`, {
                method: init.method ?? "POST",
                headers: {
                    cookie: `sequential-token=${await token(init.claims)}`,
                    "content-type": init.type ?? "application/octet-stream",
                },
                body: init.body ?? null,
            })
        );
    }

    const get = (url: string, headers: Record<string, string> = {}) =>
        sq.handleFiles(new Request(`http://app.test${url}`, { headers }));
    const json = async (response: Response) => (await response.json()) as Record<string, string>;
    const start = async (size: number) =>
        (
            await json(
                await call("upload/chunked", {
                    type: "application/json",
                    body: JSON.stringify({ name: "big.bin", size, public: true }),
                })
            )
        ).uploadId!;

    describe("uploads", () => {
        it("stores the body of a request", async () => {
            const response = await call("upload?name=notes.txt&type=text/plain&public=true", {
                body: "hello",
            });

            expect(response.status).toBe(200);
            const { id } = await json(response);
            expect(await avatarOf(id!)).toMatchObject({ name: "notes.txt", size: 5 });
        });

        it("needs a valid token", async () => {
            const response = await sq.handleFiles(
                new Request(`${base}/upload?name=a&public=true`, {
                    method: "POST",
                    headers: { "content-type": "application/octet-stream" },
                    body: "hello",
                })
            );

            expect(response.status).toBe(401);
            expect(objects.size).toBe(0);
        });

        it.each(["upload?name=a&public=true", "upload/chunked"])(
            "needs the permission for %s",
            async path => {
                const response = await call(path, {
                    claims: { scopes: [] },
                    type: path.includes("chunked")
                        ? "application/json"
                        : "application/octet-stream",
                    body: "{}",
                });

                expect(response.status).toBe(403);
            }
        );

        it.each(["text/plain", "multipart/form-data", "application/x-www-form-urlencoded"])(
            "rejects what a form of another website can send: %s",
            async type => {
                for (const path of [
                    "upload?name=a&public=true",
                    "upload/chunked",
                    "upload/chunked/x/complete",
                ]) {
                    expect((await call(path, { type, body: "hello" })).status).toBe(415);
                }
                expect(objects.size).toBe(0);
            }
        );

        it("uses the context of resolveContext", async () => {
            const response = await sq.handleFiles(
                new Request(`${base}/upload?name=a&public=true`, {
                    method: "POST",
                    headers: { "content-type": "application/octet-stream" },
                    body: "hello",
                }),
                { resolveContext: () => ({ tenantId, caller: root }) }
            );

            expect(response.status).toBe(200);
        });

        it("stops reading a body which is too large", async () => {
            sq = instance(config({ maxSizeMb: 1 / 1024 }));

            const response = await call("upload?name=a&public=true", { body: "x".repeat(2000) });

            expect(response.status).toBe(413);
            expect(objects.size).toBe(0);
        });

        it("does not tell the client why the storage failed", async () => {
            intercept = () => 403;

            const response = await call("upload?name=a&public=true", { body: "hello" });

            expect(response.status).toBe(500);
            expect(await json(response)).toEqual({ error: "the upload failed" });
        });

        it.each([
            ["GET", "upload"],
            ["POST", "upload/chunked/some-id/0"],
            ["POST", "embed/some-token"],
        ])("answers %s %s with 405", async (method, path) => {
            const response = await sq.handleFiles(new Request(`${base}/${path}`, { method }));
            expect(response.status).toBe(405);
        });
    });

    describe("uploads in chunks", () => {
        const size = CHUNK_SIZE + 10;
        const content = Buffer.alloc(size, 7);
        content.write("the end", CHUNK_SIZE);
        const put = (id: string, index: number | string, body: Uint8Array) =>
            call(`upload/chunked/${id}/${index}`, { method: "PUT", body: body as BodyInit });
        const complete = (id: string) =>
            call(`upload/chunked/${id}/complete`, { type: "application/json", body: "{}" });

        it("puts the chunks together, in any order, and removes them", async () => {
            const id = await start(size);

            expect((await put(id, 1, content.subarray(CHUNK_SIZE))).status).toBe(204);
            expect(fileObjects()).toEqual([`tests/${tenantId}/files/uploads/${id}/1`]);
            expect((await put(id, 0, content.subarray(0, CHUNK_SIZE))).status).toBe(204);

            const response = await complete(id);

            expect(response.status).toBe(200);
            expect(fileObjects()).toEqual([expect.stringMatching(`/files/[0-9a-f]{16}-${size}$`)]);
            expect(objects.get(fileObjects()[0]!)!.equals(content)).toBe(true);
            expect(await query("SELECT id FROM sequential_file_upload;")).toEqual([]);
        });

        it("dedupes with a file which was uploaded at once", async () => {
            const direct = await sq.uploadFile(tenantId, root, {
                name: "big.bin",
                public: true,
                data: content,
            });

            const id = await start(size);
            await put(id, 0, content.subarray(0, CHUNK_SIZE));
            await put(id, 1, content.subarray(CHUNK_SIZE));

            expect((await json(await complete(id))).id).toBe(direct);
        });

        it("cannot be completed while a chunk is missing, but afterwards", async () => {
            const id = await start(size);
            await put(id, 0, content.subarray(0, CHUNK_SIZE));

            const response = await complete(id);
            expect(response.status).toBe(409);
            expect(await json(response)).toEqual({ error: "chunk 1 was not uploaded" });

            await put(id, 1, content.subarray(CHUNK_SIZE));
            expect((await complete(id)).status).toBe(200);
        });

        it.each([
            ["too short", 1, 9, 400],
            ["too long", 1, 11, 413],
            ["behind the end", 2, 10, 400],
            ["no number", "../1x", 10, 404],
        ])("rejects a chunk which is %s", async (_, index, length, status) => {
            const id = await start(size);

            expect((await put(id, index, Buffer.alloc(length))).status).toBe(status);
            expect(objects.size).toBe(0);
        });

        it("rejects a file which is too large before any chunk is sent", async () => {
            sq = instance(config({ maxSizeMb: 1 }));

            const response = await call("upload/chunked", {
                type: "application/json",
                body: JSON.stringify({ name: "big.bin", size, public: true }),
            });

            expect(response.status).toBe(413);
        });

        it.each(["not json", "null", `{"name":"a"}`, `{"name":"a","size":-1}`])(
            "rejects the start %s",
            async body => {
                expect(
                    (await call("upload/chunked", { type: "application/json", body })).status
                ).toBe(400);
            }
        );

        it("does not find the upload of another tenant", async () => {
            const id = await start(size);

            const response = await call(`upload/chunked/${id}/1`, {
                method: "PUT",
                body: content.subarray(CHUNK_SIZE),
                claims: { superuser: true, tenantId: otherTenantId },
            });

            expect(response.status).toBe(404);
        });

        it("works with the client of the browser", async () => {
            const jwt = await token();
            vi.stubGlobal("fetch", (input: string | Request, init?: RequestInit) =>
                typeof input === "string" && input.startsWith("http://app.test")
                    ? sq.handleFiles(new Request(input, init))
                    : realFetch(input, init)
            );
            const progress: number[] = [];

            try {
                const options = {
                    url: base,
                    headers: { authorization: `Bearer ${jwt}` },
                    public: true as const,
                };
                const large = await uploadFromBrowser(new File([content], "big.bin"), {
                    ...options,
                    onProgress: value => progress.push(value),
                });
                const small = await uploadFromBrowser(
                    new File(["hello"], "notes.txt", { type: "text/plain" }),
                    options
                );

                expect(await avatarOf(large)).toMatchObject({ name: "big.bin", size });
                expect(await avatarOf(small)).toMatchObject({
                    name: "notes.txt",
                    mimeType: "text/plain",
                });
                expect(progress).toEqual([CHUNK_SIZE / size, 1]);

                sq = instance(config({ maxSizeMb: 1 / 1024 / 1024 }));
                await expect(uploadFromBrowser(new File(["hello"], "a"), options)).rejects.toThrow(
                    "larger than the allowed"
                );
            } finally {
                vi.unstubAllGlobals();
            }
        });
    });

    describe("serving", () => {
        it("embeds an image, without letting it run scripts", async () => {
            const file = await avatarOf(await upload(svg, "logo.svg"));

            const response = await get(file.url);

            expect(response.status).toBe(200);
            expect(await response.text()).toBe(svg);
            expect(Object.fromEntries(response.headers)).toMatchObject({
                "content-type": "image/svg+xml",
                "content-disposition": expect.stringMatching(/^inline/),
                "x-content-type-options": "nosniff",
                "content-security-policy": expect.stringContaining("sandbox"),
            });
        });

        it("only offers other files as a download", async () => {
            const file = await avatarOf(
                await upload("<script>alert(1)</script>", "a.html", "text/html")
            );

            expect((await get(file.url)).status).toBe(415);
            expect((await get(file.downloadUrl)).status).toBe(200);
        });

        it("downloads with the name of the file", async () => {
            const file = await avatarOf(await upload("hello", `Grüße "1".txt`));

            const response = await get(file.downloadUrl);

            expect(response.headers.get("content-disposition")).toBe(
                `attachment; filename="Gr__e _1_.txt"; filename*=UTF-8''Gr%C3%BC%C3%9Fe%20%221%22.txt`
            );
        });

        it("answers range requests, which videos need", async () => {
            const file = await avatarOf(await upload("0123456789", "clip.mp4", "video/mp4"));

            const part = await get(file.url, { range: "bytes=2-4" });
            expect(part.status).toBe(206);
            expect(part.headers.get("content-range")).toBe("bytes 2-4/10");
            expect(await part.text()).toBe("234");

            expect((await get(file.url, { range: "bytes=50-60" })).status).toBe(416);
        });

        it.each([
            ["a changed signature", (url: string) => `${url.slice(0, -4)}AAAA`],
            ["another tenant", (url: string) => url.replace(`/${tenantId}.`, `/${otherTenantId}.`)],
            ["no signature", (url: string) => url.slice(0, url.lastIndexOf("."))],
        ])("answers a url with %s with 404", async (_, change) => {
            const file = await avatarOf(await upload(svg, "logo.svg"));
            requests = [];

            expect((await get(change(file.url))).status).toBe(404);
            expect(requests).toEqual([]);
        });

        it("answers the url of a deleted file with 404", async () => {
            const file = await avatarOf(await upload(svg, "logo.svg"));
            await query("DELETE FROM sequential_file;");

            expect((await get(file.url)).status).toBe(404);
        });

        it("answers with 502 if the storage fails", async () => {
            const file = await avatarOf(await upload(svg, "logo.svg"));
            intercept = () => 403;

            expect((await get(file.url)).status).toBe(502);
        });

        it("uses the configured url", async () => {
            sq = instance(config({ url: "https://cdn.test/files/" }));

            const file = await avatarOf(await upload(svg, "logo.svg"));

            expect(file.url).toMatch(/^https:\/\/cdn\.test\/files\/embed\//);
        });
    });
});

const realFetch = globalThis.fetch;

describe("files with scopes", () => {
    const uploadScoped = (scopes: string[], name = "logo.svg") =>
        sq.uploadFile(tenantId, root, { name, scopes, data: bytes(svg) });
    const uploadPublic = () =>
        sq.uploadFile(tenantId, root, { name: "logo.svg", public: true, data: bytes(svg) });
    const scopedFile = async (scopes = ["hr", "admin"]) => avatarOf(await uploadScoped(scopes));
    const jwt = (claims: object, secret = jwtSecret, expires = "1h") =>
        new SignJWT({ tenantId, ...claims })
            .setProtectedHeader({ alg: "HS256" })
            .setExpirationTime(expires)
            .sign(new TextEncoder().encode(secret));
    const get = (url: string, headers: Record<string, string> = {}) =>
        sq.handleFiles(new Request(`http://app.test${url}`, { headers }));
    const getWith = async (url: string, claims: object) => get(`${url}?jwt=${await jwt(claims)}`);

    it.each(["url", "downloadUrl"] as const)(
        "serves the %s of a public file to everyone",
        async key => {
            const file = await avatarOf(await uploadPublic());

            const response = await get(file[key]);

            expect(response.status).toBe(200);
            expect(await response.text()).toBe(svg);
        }
    );

    it("returns the scopes with the file, sorted", async () => {
        expect(await scopedFile(["hr", "admin", "hr"])).toMatchObject({ scopes: ["admin", "hr"] });
    });

    it.each(["url", "downloadUrl"] as const)("does not serve the %s without a JWT", async key => {
        const file = await scopedFile();
        requests = [];

        expect((await get(file[key])).status).toBe(401);
        expect(requests).toEqual([]);
    });

    it.each(["url", "downloadUrl"] as const)(
        "serves the %s with a JWT as query param",
        async key => {
            const response = await getWith((await scopedFile())[key], { scopes: ["hr"] });

            expect(response.status).toBe(200);
            expect(await response.text()).toBe(svg);
        }
    );

    it("serves it with a JWT as header", async () => {
        const file = await scopedFile();

        const response = await get(file.url, {
            authorization: `Bearer ${await jwt({ scopes: ["admin"] })}`,
        });

        expect(response.status).toBe(200);
    });

    it("serves it to superusers", async () => {
        expect((await getWith((await scopedFile()).url, { superuser: true })).status).toBe(200);
    });

    it.each([
        ["other scopes", { scopes: ["sales"] }],
        ["no scopes", {}],
        ["the scope in another tenant", { scopes: ["hr"], tenantId: otherTenantId }],
        ["a superuser of another tenant", { superuser: true, tenantId: otherTenantId }],
    ])("does not serve it to a JWT with %s", async (_, claims) => {
        const file = await scopedFile();
        requests = [];

        expect((await getWith(file.url, claims)).status).toBe(403);
        expect(requests).toEqual([]);
    });

    it.each([
        ["an expired JWT", () => jwt({ scopes: ["hr"] }, jwtSecret, "-1h")],
        ["a JWT of another secret", () => jwt({ scopes: ["hr"] }, `${jwtSecret}-other`)],
        ["something which is no JWT", () => Promise.resolve("nope")],
    ])("does not serve it with %s", async (_, token) => {
        const file = await scopedFile();

        expect((await get(`${file.url}?jwt=${await token()}`)).status).toBe(401);
    });

    describe("with a cookie", () => {
        const cookie = async (claims: object, name = "sequential-token") => ({
            cookie: `${name}=${await jwt(claims)}`,
        });

        it.each(["url", "downloadUrl"] as const)("serves the %s", async key => {
            const file = await scopedFile();

            const response = await get(file[key], await cookie({ scopes: ["hr"] }));

            expect(response.status).toBe(200);
        });

        it.each([
            ["other scopes", { scopes: ["sales"] }],
            ["another tenant", { scopes: ["hr"], tenantId: otherTenantId }],
        ])("does not serve it to a JWT with %s", async (_, claims) => {
            const file = await scopedFile();

            expect((await get(file.url, await cookie(claims))).status).toBe(403);
        });

        it("uses the configured name of the cookie", async () => {
            const file = await scopedFile();
            sq = instance({ ...config(), auth: { jwtSecret, cookie: "session" } });

            expect((await get(file.url, await cookie({ scopes: ["hr"] }, "session"))).status).toBe(
                200
            );
            expect((await get(file.url, await cookie({ scopes: ["hr"] }))).status).toBe(401);
        });

        it("prefers the query param", async () => {
            const file = await scopedFile();
            const url = `${file.url}?jwt=${await jwt({ scopes: ["sales"] })}`;

            expect((await get(url, await cookie({ scopes: ["hr"] }))).status).toBe(403);
        });

        it("prefers the header over both", async () => {
            const file = await scopedFile();
            const url = `${file.url}?jwt=${await jwt({ scopes: ["sales"] })}`;

            const response = await get(url, {
                ...(await cookie({ scopes: ["sales"] })),
                authorization: `Bearer ${await jwt({ scopes: ["hr"] })}`,
            });

            expect(response.status).toBe(200);
        });
    });

    it("still needs the signed url", async () => {
        const file = await scopedFile();
        const url = `${file.url.slice(0, -4)}AAAA`;

        expect((await getWith(url, { superuser: true })).status).toBe(404);
    });

    it("protects range requests too", async () => {
        const file = await scopedFile();

        expect((await get(file.url, { range: "bytes=0-3" })).status).toBe(401);
    });

    it("does not tell the type of the file without permission", async () => {
        const id = await sq.uploadFile(tenantId, root, {
            name: "salary.pdf",
            mimeType: "application/pdf",
            scopes: ["hr"],
            data: bytes("secret"),
        });
        const file = await avatarOf(id);

        expect((await get(file.url)).status).toBe(401);
    });

    it("is not cached", async () => {
        const response = await getWith((await scopedFile()).url, { scopes: ["hr"] });

        expect(response.headers.get("cache-control")).toBe("private, no-store");
        expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    });

    it("asks resolveContext instead of the JWT, if there is one", async () => {
        const file = await scopedFile();
        const as = (scopes: string[]) =>
            sq.handleFiles(new Request(`http://app.test${file.url}`), {
                resolveContext: () => ({ tenantId, caller: { scopes } }),
            });

        expect((await as(["hr"])).status).toBe(200);
        expect((await as(["sales"])).status).toBe(403);
    });

    it("is another file than the same upload with other scopes or a public one, with the same content", async () => {
        const ids = [
            await uploadPublic(),
            await uploadScoped(["hr"]),
            await uploadScoped(["admin"]),
            await uploadScoped(["admin", "hr"]),
        ];

        expect(new Set(ids).size).toBe(4);
        expect(await uploadScoped(["hr", "admin"])).toBe(ids[3]);
        expect(objects.size).toBe(1);
    });

    it.each([[[""]], [[1]], ["hr"], [null]])("rejects the scopes %j", async scopes => {
        await expect(
            sq.uploadFile(tenantId, root, {
                name: "a",
                data: bytes("a"),
                scopes: scopes as never,
            })
        ).rejects.toThrow("list of non-empty strings");
        expect(objects.size).toBe(0);
    });

    describe.each([
        ["in one request", 5],
        ["in chunks", CHUNK_SIZE + 1],
    ])("uploaded from the browser %s", (_, size) => {
        it("has the scopes", async () => {
            const token = await jwt({ superuser: true });
            vi.stubGlobal("fetch", (input: string | Request, init?: RequestInit) =>
                typeof input === "string" && input.startsWith("http://app.test")
                    ? sq.handleFiles(new Request(input, init))
                    : realFetch(input, init)
            );

            try {
                const id = await uploadFromBrowser(new File([Buffer.alloc(size, 7)], "a.bin"), {
                    url: "http://app.test/files",
                    headers: { authorization: `Bearer ${token}` },
                    scopes: ["hr", "payroll, management"],
                });

                expect(await avatarOf(id)).toMatchObject({
                    size,
                    scopes: ["hr", "payroll, management"],
                });
            } finally {
                vi.unstubAllGlobals();
            }
        });
    });
});

describe("cleaning up files", () => {
    const cleanup = () => sq.schema.cleanupFiles();
    const files = () =>
        query(
            `SELECT name, unreferenced_since IS NOT NULL AS unreferenced, marked_at IS NOT NULL AS marked
                FROM sequential_file ORDER BY name;`
        );
    /** as if this much time had passed */
    const age = (days: number) =>
        query(
            `UPDATE sequential_file SET unreferenced_since = unreferenced_since - make_interval(days => $1),
                marked_at = marked_at - make_interval(days => $1);`,
            [days]
        );
    async function mark() {
        await age(31);
        await cleanup();
    }

    it("leaves a new file alone", async () => {
        await upload("hello");

        expect(await cleanup()).toEqual({ deleted: [], failed: [] });
        expect(await files()).toEqual([{ name: "notes.txt", unreferenced: true, marked: false }]);
    });

    it("marks a file which is not referenced for 30 days, without deleting it", async () => {
        await upload("hello");

        await age(29);
        await cleanup();
        expect(await files()).toMatchObject([{ marked: false }]);

        await age(2);
        await cleanup();
        expect(await files()).toMatchObject([{ marked: true }]);
        expect(objects.size).toBe(1);
    });

    it("deletes a marked file and its content after another 7 days", async () => {
        await upload("hello");
        await mark();

        await age(6);
        expect((await cleanup()).deleted).toEqual([]);

        await age(2);
        expect((await cleanup()).deleted).toEqual([{ tenantId, files: 1 }]);
        expect(await files()).toEqual([]);
        expect(objects.size).toBe(0);
    });

    it("never marks and deletes in the same run", async () => {
        await upload("hello");
        await age(1000);

        await cleanup();

        expect(await files()).toMatchObject([{ marked: true }]);
    });

    it("uses the configured days", async () => {
        sq = instance(config({ unusedAfterDays: 2, deleteAfterDays: 1 }));
        await upload("hello");

        await age(3);
        await cleanup();
        await age(2);

        expect((await cleanup()).deleted).toEqual([{ tenantId, files: 1 }]);
    });

    it.each(["unusedAfterDays", "deleteAfterDays"] as const)("rejects %s of 0", async key => {
        sq = instance(config({ [key]: 0 }));

        await expect(cleanup()).rejects.toThrow(`files.${key}`);
    });

    it("unmarks a file which is referenced again", async () => {
        const id = await upload("hello");
        await mark();

        await setProfile(id);
        await age(100);
        await cleanup();

        expect(await files()).toEqual([{ name: "notes.txt", unreferenced: false, marked: false }]);
    });

    it("unmarks a file which is uploaded again", async () => {
        await upload("hello");
        await mark();

        await upload("hello");

        expect(await files()).toMatchObject([{ marked: false }]);
    });

    it("keeps files which are referenced inside of arrays and objects", async () => {
        await attach(await upload("hello"));
        await age(1000);
        await cleanup();

        expect(await files()).toEqual([{ name: "notes.txt", unreferenced: false, marked: false }]);
    });

    it("counts from when the last reference is gone", async () => {
        await setProfile(await upload("hello"));
        await cleanup();
        await setProfile(null);

        await cleanup();

        expect(await files()).toEqual([{ name: "notes.txt", unreferenced: true, marked: false }]);
    });

    it("keeps files which only the table of another deployment references", async () => {
        const id = await upload("hello");
        await query("CREATE TABLE file_users_old (id TEXT, photo TEXT);");
        await query("INSERT INTO file_users_old VALUES ('u1', $1);", [id]);
        await run(() =>
            runInTransaction("sequential", async db => {
                await db.query(
                    `UPDATE deployment SET schema = jsonb_set(schema, '{projections}',
                        schema->'projections' || '[{"name":"old","dataTableName":"file_users_old","fields":{"photo":"File"}}]'::jsonb)
                        WHERE id = $1;`,
                    [deploymentId]
                );
                await db.query(
                    "INSERT INTO projection_deployment_done (data_table_name, tenant_id) VALUES ('file_users_old', $1);",
                    [tenantId]
                );
            })
        );

        try {
            await age(1000);
            await cleanup();

            expect(await files()).toMatchObject([{ unreferenced: false, marked: false }]);
        } finally {
            await query("DROP TABLE file_users_old;");
        }
    });

    it("keeps files which are referenced deep inside of objects and arrays", async () => {
        const first = await upload("one", "1-first.txt");
        const second = await upload("two", "2-second-row.txt");
        const inner = await upload("three", "3-array-in-array.txt");
        await upload("four", "4-unused.txt");
        const fields = {
            page: {
                data: {
                    sections: {
                        elementType: {
                            data: {
                                image: "File|Null",
                                rows: {
                                    elementType: { elementType: { data: { file: "File" } } },
                                },
                            },
                        },
                    },
                },
            },
        };
        const pages = [
            {
                sections: [
                    { image: null, rows: [] },
                    { image: first, rows: [[], [{ file: inner }]] },
                ],
            },
            { sections: [{ image: second, rows: [] }] },
        ];

        await query("CREATE TABLE file_deep (page JSONB);");
        await query("INSERT INTO file_deep SELECT * FROM jsonb_array_elements($1::jsonb);", [
            JSON.stringify(pages),
        ]);

        try {
            await run(() =>
                runInTransaction("sequential", async db => {
                    await db.query(
                        `UPDATE deployment SET schema = jsonb_set(schema, '{projections}',
                            schema->'projections' || $2::jsonb) WHERE id = $1;`,
                        [
                            deploymentId,
                            JSON.stringify([{ name: "deep", dataTableName: "file_deep", fields }]),
                        ]
                    );
                    await db.query(
                        "INSERT INTO projection_deployment_done (data_table_name, tenant_id) VALUES ('file_deep', $1);",
                        [tenantId]
                    );
                })
            );

            await age(1000);
            expect((await cleanup()).failed).toEqual([]);

            expect(await files()).toEqual([
                { name: "1-first.txt", unreferenced: false, marked: false },
                { name: "2-second-row.txt", unreferenced: false, marked: false },
                { name: "3-array-in-array.txt", unreferenced: false, marked: false },
                { name: "4-unused.txt", unreferenced: true, marked: true },
            ]);
        } finally {
            await query("DROP TABLE file_deep;");
        }
    });

    it("touches nothing while a deployment fills its tables", async () => {
        await upload("hello");
        await mark();
        await age(8);
        await run(() =>
            runInTransaction("sequential", db =>
                db.query(
                    "DELETE FROM projection_deployment_done WHERE tenant_id = $1 AND data_table_name = 'file_users';",
                    [tenantId]
                )
            )
        );

        expect((await cleanup()).deleted).toEqual([]);
        expect(objects.size).toBe(1);
    });

    it("waits for running publishes and checks again before deleting", async () => {
        const id = await upload("hello");
        await mark();
        await age(8);

        let finishPublish!: () => void;
        let started!: () => void;
        const running = new Promise<void>(resolve => (started = resolve));
        const publish = run(() =>
            runInTransaction(tenantDb, async db => {
                await lockEventLogShared(db);
                await db.query(
                    "INSERT INTO file_users (id, avatar, attachments) VALUES ('u2', $1, '[]');",
                    [id]
                );
                started();
                await new Promise<void>(resolve => (finishPublish = resolve));
            })
        );
        await running;

        const cleaning = cleanup();
        await vi.waitFor(async () => {
            const waiting = await query(
                "SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database());"
            );
            expect(waiting).not.toEqual([]);
        });
        finishPublish();
        await publish;

        expect((await cleaning).deleted).toEqual([]);
        expect(await files()).toEqual([{ name: "notes.txt", unreferenced: false, marked: false }]);
    });

    it("keeps content which another file still uses", async () => {
        await upload("hello", "a.txt");
        await mark();
        await age(8);
        const kept = await upload("hello", "b.txt");
        await setProfile(kept);

        expect((await cleanup()).deleted).toEqual([{ tenantId, files: 1 }]);
        expect(await files()).toMatchObject([{ name: "b.txt" }]);
        expect(objects.size).toBe(1);
    });

    it("tries again if the storage could not delete the content", async () => {
        await upload("hello");
        await mark();
        await age(8);
        intercept = method => (method === "DELETE" ? 403 : undefined);

        expect((await cleanup()).failed).toEqual([
            { tenantId, error: expect.stringContaining("status 403") },
        ]);
        expect(objects.size).toBe(1);

        intercept = () => undefined;
        expect((await cleanup()).failed).toEqual([]);
        expect(objects.size).toBe(0);
    });

    it("removes the chunks of uploads which were never completed", async () => {
        const response = await sq.handleFiles(
            new Request("http://app.test/upload/chunked", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ name: "a", size: 5, public: true }),
            }),
            { resolveContext: () => ({ tenantId, caller: root }) }
        );
        const { uploadId } = (await response.json()) as { uploadId: string };
        await sq.handleFiles(
            new Request(`http://app.test/upload/chunked/${uploadId}/0`, {
                method: "PUT",
                body: "hello",
            }),
            { resolveContext: () => ({ tenantId, caller: root }) }
        );

        await cleanup();
        expect(objects.size).toBe(1);

        await query("UPDATE sequential_file_upload SET created_at = now() - interval '25 hours';");
        await cleanup();
        expect(objects.size).toBe(0);
        expect(await query("SELECT id FROM sequential_file_upload;")).toEqual([]);
    });

    it("keeps the tables of the files when a deployment is promoted", async () => {
        await upload("hello");
        await run(() =>
            runInTransaction("sequential", async db => {
                const promoted = await db.query("SELECT id FROM deployment WHERE promoted;");
                await db.query("UPDATE deployment SET parent_id = $2 WHERE id = $1;", [
                    deploymentId,
                    promoted.rows[0]?.id ?? null,
                ]);
                await db.query(
                    `INSERT INTO projection_deployment_done (data_table_name, tenant_id)
                        SELECT p, t.id FROM tenant t, unnest($1::text[]) p ON CONFLICT DO NOTHING;`,
                    [projections.map(p => p.dataTableName)]
                );
            })
        );

        try {
            await run(() => promote(deploymentId));

            expect(await files()).toHaveLength(1);
        } finally {
            await run(() =>
                runInTransaction("sequential", db =>
                    db.query(
                        "DELETE FROM projection_deployment_done WHERE data_table_name = ANY($1::text[]);",
                        [projections.map(p => p.dataTableName)]
                    )
                )
            );
        }
    });

    describe("route", () => {
        const call = (secret: string) =>
            sq.schema.handleFileCleanup(
                new Request("http://app.test/cleanup-files", {
                    headers: { authorization: `Bearer ${secret}` },
                })
            );

        it("needs a secret", async () => {
            expect((await call("wrong")).status).toBe(401);
        });

        it("answers with what was deleted", async () => {
            await upload("hello");
            await mark();
            await age(8);

            const response = await call("cron-secret-which-is-long-enough!!");

            expect(response.status).toBe(200);
            expect(await response.json()).toEqual({
                deleted: [{ tenantId, files: 1 }],
                failed: [],
            });
        });

        it("answers with 500 if a tenant failed", async () => {
            await upload("hello");
            await mark();
            await age(8);
            intercept = () => 403;

            expect((await call("deploy-secret-which-is-long-enough")).status).toBe(500);
        });
    });
});

describe("the folder of a tenant", () => {
    it("contains everything which is stored for it, of files and of the event archive", async () => {
        const archiving = instance({
            ...config(),
            archive: { olderThanDays: 36_500, batchSize: 1, s3: config().files!.s3 },
        });
        sq = archiving;
        const id = await upload("hello");
        await setProfile(id);
        await query("UPDATE event SET created_at = '1900-01-01';");

        intercept = () => undefined;
        const result = await archiving.schema.archive();
        expect(result.archived).toContainEqual({ tenantId, archives: 1 });

        await sq
            .handleFiles(
                new Request("http://app.test/upload/chunked", {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ name: "a", size: 5, public: true }),
                }),
                { resolveContext: () => ({ tenantId, caller: root }) }
            )
            .then(async response => {
                const { uploadId } = (await response.json()) as { uploadId: string };
                await sq.handleFiles(
                    new Request(`http://app.test/upload/chunked/${uploadId}/0`, {
                        method: "PUT",
                        body: "world",
                    }),
                    { resolveContext: () => ({ tenantId, caller: root }) }
                );
            });

        const written = requests.filter(r => r.method === "PUT").map(r => r.key);
        expect(written).toEqual([
            expect.stringMatching(`^tests/${tenantId}/files/[0-9a-f]{16}-5$`),
            expect.stringMatching(`^tests/${tenantId}/events/`),
            expect.stringMatching(`^tests/${tenantId}/files/uploads/.+/0$`),
        ]);
    });
});
