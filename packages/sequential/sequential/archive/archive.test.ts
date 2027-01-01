import { createServer, type Server } from "node:http";
import { type AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { newSequential } from "@/index";
import { withConfig } from "@/sequential/config";
import type { SequentialConfig } from "@/sequential/configTypes";
import { projectionDataById } from "@/sequential/data";
import { migrate } from "@/sequential/db/migration";
import { lockEventLogShared, runInTransaction } from "@/sequential/db/postgres";
import { applyEventsBatch, type ApplyEventsCursor } from "@/sequential/deploy/applyEvents";
import { createDataTables } from "@/sequential/deploy/dataTables";
import { promote } from "@/sequential/deploySchema";
import { publishEvent } from "@/sequential/events/publish";
import { ensureTenant } from "@/sequential/events/tenant";
import { invalidate } from "@/sequential/gdpr/invalidate";
import { storeSchema } from "@/sequential/persistence/schema";
import type { DeploymentSchema, Projection } from "@/sequential/types";
import { archiveEvents } from "./archive";
import { decodeArchive } from "./events";

const root = { superuser: true } as const;
const tenantId = "test_archive";
const tenantDb = `s_${tenantId}`;
const deploymentId = "test-archive";

const events: DeploymentSchema["events"] = [
    {
        name: "ArchiveRenamed",
        payloadFields: { userId: "ID", name: "String", age: "Int" },
        gdpr: { name: { owner: "userId", fallback: "" } },
    },
    { name: "ArchiveNoted", payloadFields: { userId: "ID", authorId: "ID", note: "String" } },
];

const users: Projection = {
    name: "archiveUsers",
    dataTableName: "archive_users",
    fields: { name: "String", count: "Int" },
    upsert: { ArchiveRenamed: "userId" },
    gdpr: { name: "Deleted user" },
    logic: (event: any, current: any) => ({
        name: event.payloadFields.name,
        count: (current?.count ?? 0) + 1,
    }),
};
const schema: DeploymentSchema = { events, projections: [users] };

// An S3 which keeps the objects in memory. Tests can let requests fail or wait.
const objects = new Map<string, Buffer>();
let intercept: (method: string, key: string) => Promise<number | void> | number | void;
let requests: { method: string; key: string; authorization: string }[];
let server: Server;
let endpoint: string;

function startS3() {
    server = createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on("data", chunk => chunks.push(chunk as Buffer));
        request.on("end", () => {
            void (async () => {
                const method = request.method!;
                const key = decodeURIComponent(request.url!.replace(/^\/test-bucket\//, ""));
                requests.push({ method, key, authorization: request.headers.authorization ?? "" });
                const status = await intercept(method, key);

                if (status) {
                    response.writeHead(status).end();
                } else if (method === "PUT") {
                    objects.set(key, Buffer.concat(chunks));
                    response.writeHead(200).end();
                } else {
                    const object = objects.get(key);
                    response.writeHead(object ? 200 : 404).end(object);
                }
            })();
        });
    });

    return new Promise<void>(resolve => {
        server.listen(0, "127.0.0.1", () => {
            endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
            resolve();
        });
    });
}

// The job runs for all tenants of the database, which tests share with local development. Only
// events which are older than a century are archived here, so nothing else is touched.
function config(archive: SequentialConfig["archive"] = {}): SequentialConfig {
    return {
        database: { url: process.env.DATABASE_URL },
        deployments: { id: "test-archive-publisher" },
        secrets: {
            deploy: "deploy-secret-which-is-long-enough",
            cron: "cron-secret-which-is-long-enough!!",
        },
        archive: {
            olderThanDays: 36_500,
            batchSize: 3,
            s3: {
                bucket: "test-bucket",
                region: "eu-central-1",
                accessKeyId: "key",
                secretAccessKey: "secret",
                endpoint,
                prefix: "tests/",
            },
            ...archive,
        },
    };
}

const archive = (overrides: SequentialConfig["archive"] = {}) =>
    withConfig(config(overrides), () => archiveEvents(events));
const run = <T>(callback: () => Promise<T>) => withConfig(config(), callback);

const publish = (name: string, userId = "u1") =>
    run(() =>
        publishEvent(schema, tenantId, root, {
            name: "ArchiveRenamed",
            payloadFields: { userId, name, age: 30 },
        })
    );
const forget = (userId = "u1", target = schema, projectionName = "archiveUsers") =>
    run(() => invalidate(target, tenantId, root, projectionName, userId));
const read = (id = "u1") =>
    run(() => projectionDataById(schema, tenantId, root, "archiveUsers", id));

const query = (sql: string, values: unknown[] = []) =>
    run(() => runInTransaction(tenantDb, async db => (await db.query(sql, values)).rows));
const makeOld = () => query("UPDATE event SET created_at = '1900-01-01';");
const storedSerials = async () =>
    (await query("SELECT serial FROM event ORDER BY serial;")).map(row => Number(row.serial));
const pendingRewrites = async () =>
    (await query("SELECT serial FROM event_archive_rewrite ORDER BY serial;")).map(row =>
        Number(row.serial)
    );

const key = (first: number, last: number) =>
    `tests/${tenantId}/events/${String(first).padStart(19, "0")}-${String(last).padStart(19, "0")}.jsonl.gz`;
const archived = (first: number, last: number) => decodeArchive(objects.get(key(first, last))!);
const names = (first: number, last: number) => archived(first, last).map(e => e.payload.name);

async function publishOld(...titles: string[]) {
    for (const title of titles) {
        await publish(title);
    }
    await makeOld();
}

async function fill(target: DeploymentSchema, batchSize = 1000) {
    await run(async () => {
        let cursor: ApplyEventsCursor | null | undefined;

        do {
            cursor = await applyEventsBatch(target, cursor ?? { tenantIds: [tenantId] }, batchSize);
        } while (cursor);
    });
}

/** a new table for the same events, as a deployment with a changed projection creates it */
async function newTable(projection: Projection, schemaEvents = events) {
    const target: DeploymentSchema = { events: schemaEvents, projections: [projection] };
    await run(() => runInTransaction("sequential", db => createDataTables(db, target)));
    return target;
}
const usersV2: Projection = { ...users, dataTableName: "archive_users_v2" };
const readV2 = () => query("SELECT name, count FROM archive_users_v2 WHERE id = 'u1';");

async function cleanUp() {
    await run(() =>
        runInTransaction("sequential", async db => {
            await db.query("DELETE FROM deployment WHERE id = $1;", [deploymentId]);
            await db.query("DELETE FROM projection_deployment_done WHERE tenant_id = $1;", [
                tenantId,
            ]);
            await db.query("DELETE FROM tenant WHERE id = $1;", [tenantId]);
        })
    );
}

describe("event archive", () => {
    beforeAll(async () => {
        await startS3();
        await run(migrate);
    });

    beforeEach(async () => {
        objects.clear();
        requests = [];
        intercept = () => undefined;
        vi.spyOn(console, "error").mockImplementation(() => undefined);

        await cleanUp();
        await run(() => ensureTenant(tenantId));
        await query(
            `DROP TABLE IF EXISTS archive_users, archive_users_v2, event, projection_progress,
                projection_gdpr_event, event_archive, event_archive_gdpr, event_archive_rewrite;`
        );
        await run(() =>
            runInTransaction("sequential", async db => {
                await createDataTables(db, schema);
                await db.query(
                    "INSERT INTO projection_deployment_done (data_table_name, tenant_id) VALUES ($1, $2);",
                    [users.dataTableName, tenantId]
                );
            })
        );

        return () => vi.restoreAllMocks();
    });

    afterAll(async () => {
        await cleanUp();
        server.close();
    });

    describe("archiving", () => {
        it("moves full batches of old events to S3 and leaves the rest", async () => {
            await publishOld("a", "b", "c", "d", "e", "f", "g");

            expect(await archive()).toEqual({
                archived: [{ tenantId, archives: 2 }],
                failed: [],
            });

            expect(await storedSerials()).toEqual([7]);
            expect([...objects.keys()]).toEqual([key(1, 3), key(4, 6)]);
            expect(names(1, 3)).toEqual(["a", "b", "c"]);
            expect(names(4, 6)).toEqual(["d", "e", "f"]);
        });

        it("stores everything of an event", async () => {
            await publishOld("a", "b", "c");
            await archive();

            expect(archived(1, 3)[0]).toEqual({
                serial: 1,
                name: "ArchiveRenamed",
                payload: { userId: "u1", name: "a", age: 30 },
                createdAt: "1900-01-01T00:00:00Z",
            });
        });

        it("signs the requests", async () => {
            await publishOld("a", "b", "c");
            await archive();

            expect(requests[0]!.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=key\//);
        });

        it("waits until a batch is complete in size", async () => {
            await publishOld("a", "b");

            expect(await archive()).toEqual({ archived: [], failed: [] });
            expect(requests).toEqual([]);

            await publishOld("c");
            await archive();

            expect(names(1, 3)).toEqual(["a", "b", "c"]);
        });

        it("waits until every event of a batch is old enough", async () => {
            await publishOld("a", "b");
            await publish("new");

            await archive();

            expect(objects.size).toBe(0);
            expect(await storedSerials()).toEqual([1, 2, 3]);
        });

        it("does not skip over a newer event to fill a batch", async () => {
            await publishOld("a", "b", "c", "d");
            await query("UPDATE event SET created_at = now() WHERE serial = 2;");

            await archive();

            expect(objects.size).toBe(0);
        });

        it("fills batches across gaps in the serials", async () => {
            await publishOld("a", "b", "c", "d");
            await query("DELETE FROM event WHERE serial = 2;");

            await archive();

            expect(archived(1, 4).map(e => e.serial)).toEqual([1, 3, 4]);
        });

        it("does nothing new without a threshold", async () => {
            await publishOld("a", "b", "c");

            expect(await archive({ olderThanDays: undefined })).toEqual({
                archived: [],
                failed: [],
            });
            expect(await storedSerials()).toEqual([1, 2, 3]);
        });

        it.each([
            [{ olderThanDays: 0 }, "archive.olderThanDays"],
            [{ olderThanDays: NaN }, "archive.olderThanDays"],
            [{ batchSize: undefined }, "archive.batchSize"],
            [{ batchSize: 0 }, "archive.batchSize"],
            [{ batchSize: 2.5 }, "archive.batchSize"],
        ])("rejects the config %o", async (overrides, message) => {
            await expect(archive(overrides)).rejects.toThrow(message);
        });

        it("reports a missing bucket and keeps the events", async () => {
            await publishOld("a", "b", "c");

            const result = await archive({ s3: {} });

            expect(result.failed).toContainEqual({
                tenantId,
                error: "the config `archive.s3.bucket` is required",
            });
            expect(await storedSerials()).toEqual([1, 2, 3]);
        });

        it("leaves a tenant alone while a deployment fills its tables", async () => {
            await publishOld("a", "b", "c");
            const target = await newTable(usersV2);
            await run(() =>
                runInTransaction("sequential", db => storeSchema(db, target, deploymentId, ""))
            );

            await archive();
            expect(objects.size).toBe(0);

            await fill(target);
            await archive();
            expect(objects.size).toBe(1);
        });

        it("waits for running publishes, which might have a lower serial", async () => {
            let release!: () => void;
            let inserted!: () => void;
            const hasInserted = new Promise<void>(resolve => (inserted = resolve));
            const running = run(() =>
                runInTransaction(tenantDb, async db => {
                    await lockEventLogShared(db);
                    await db.query(
                        `INSERT INTO event (name, payload, created_at) VALUES ('ArchiveNoted', '{}', '1900-01-01');`
                    );
                    inserted();
                    await new Promise<void>(resolve => (release = resolve));
                })
            );
            await hasInserted;
            // committed with higher serials, while the first one is not
            await query(
                `INSERT INTO event (name, payload, created_at)
                    SELECT 'ArchiveNoted', '{}', '1900-01-01' FROM generate_series(1, 3);`
            );

            const job = archive();
            await new Promise(resolve => setTimeout(resolve, 500));
            expect(objects.size).toBe(0);

            release();
            await running;
            await job;

            expect(archived(1, 3).map(e => e.serial)).toEqual([1, 2, 3]);
            expect(await storedSerials()).toEqual([4]);
        });

        it("archives every event once if two jobs run at the same time", async () => {
            await publishOld("a", "b", "c", "d", "e", "f");

            const results = await Promise.all([archive(), archive()]);

            expect(results.flatMap(r => r.failed)).toEqual([]);
            expect(names(1, 3)).toEqual(["a", "b", "c"]);
            expect(names(4, 6)).toEqual(["d", "e", "f"]);
            expect(objects.size).toBe(2);
        });
    });

    describe("failures", () => {
        it("keeps the events if the upload fails, and finishes on the next run", async () => {
            await publishOld("a", "b", "c");
            intercept = method => (method === "PUT" ? 403 : undefined);

            const result = await archive();

            expect(result.failed).toEqual([
                { tenantId, error: expect.stringContaining("returned status 403") },
            ]);
            expect(await storedSerials()).toEqual([1, 2, 3]);

            intercept = () => undefined;
            expect((await archive()).archived).toEqual([{ tenantId, archives: 1 }]);
            expect(await storedSerials()).toEqual([]);
        });

        it("keeps the events if the upload cannot be read back", async () => {
            await publishOld("a", "b", "c");
            intercept = method => (method === "GET" ? 403 : undefined);

            expect((await archive()).failed).toHaveLength(1);
            expect(await storedSerials()).toEqual([1, 2, 3]);
        });

        it("keeps the events if S3 returns something else than what was uploaded", async () => {
            await publishOld("a", "b", "c");
            intercept = (method, objectKey) => {
                if (method === "GET") {
                    objects.set(objectKey, Buffer.from("garbage"));
                }
            };

            expect((await archive()).failed).toEqual([
                { tenantId, error: expect.stringContaining("differs from its events") },
            ]);
            expect(await storedSerials()).toEqual([1, 2, 3]);
        });

        it("continues a failed archive with the same object, also if the batch size changed", async () => {
            await publishOld("a", "b", "c", "d");
            intercept = method => (method === "GET" ? 403 : undefined);
            await archive();

            intercept = () => undefined;
            await archive({ batchSize: 4 });

            expect([...objects.keys()]).toEqual([key(1, 3)]);
            expect(await storedSerials()).toEqual([4]);
        });
    });

    describe("filling new tables", () => {
        it.each([1, 2, 1000])(
            "applies archived and stored events in order (batches of %i)",
            async batchSize => {
                await publishOld("a", "b", "c", "d", "e", "f", "g", "h");
                await archive();
                expect(await storedSerials()).toEqual([7, 8]);

                await fill(await newTable(usersV2), batchSize);

                expect(await readV2()).toEqual([{ name: "h", count: "8" }]);
            }
        );

        it("works if all events are archived", async () => {
            await publishOld("a", "b", "c");
            await archive();

            await fill(await newTable(usersV2));

            expect(await readV2()).toEqual([{ name: "c", count: "3" }]);
        });

        it.each([
            ["S3 fails", () => void (intercept = () => 403), "returned status 403"],
            ["an archive is gone", () => objects.clear(), "returned status 404"],
        ])("fails instead of leaving events out if %s", async (_, breakIt, message) => {
            await publishOld("a", "b", "c", "d");
            await archive();
            const target = await newTable(usersV2);
            breakIt();

            await expect(fill(target)).rejects.toThrow(message);
            expect(await readV2()).toEqual([]);
        });
    });

    describe("promote", () => {
        const sql = (text: string, values: unknown[] = []) =>
            run(() => runInTransaction("sequential", db => db.query(text, values)));

        it("does not drop the tables of the archive", async () => {
            // other tests might have left a promoted deployment behind
            const previous = await sql(
                "UPDATE deployment SET promoted = false WHERE promoted RETURNING id;"
            );

            try {
                await run(() =>
                    runInTransaction("sequential", async db => {
                        await storeSchema(db, schema, deploymentId, "");
                        await db.query(
                            `INSERT INTO projection_deployment_done (data_table_name, tenant_id)
                                SELECT $1, id FROM tenant ON CONFLICT DO NOTHING;`,
                            [users.dataTableName]
                        );
                    })
                );
                await publishOld("a", "b", "c");
                await archive();

                await run(() => promote(deploymentId));

                const tables = await query(
                    `SELECT table_name FROM information_schema.tables
                        WHERE table_name LIKE 'event_archive%' ORDER BY table_name;`
                );
                expect(tables.map(row => row.table_name)).toEqual([
                    "event_archive",
                    "event_archive_gdpr",
                    "event_archive_rewrite",
                ]);
            } finally {
                await sql("DELETE FROM deployment WHERE id = $1;", [deploymentId]);
                await sql(
                    "DELETE FROM projection_deployment_done WHERE data_table_name = $1 AND tenant_id != $2;",
                    [users.dataTableName, tenantId]
                );
                await sql("UPDATE deployment SET promoted = true WHERE id = ANY($1);", [
                    previous.rows.map(row => row.id as string),
                ]);
            }
        });
    });

    describe("invalidating personal data", () => {
        it("replaces it in the archives and keeps everything else", async () => {
            await publish("Alice");
            await publish("Carl", "u2");
            await publishOld("Alicia");
            await archive();

            await forget();

            expect(archived(1, 3).map(e => e.payload)).toEqual([
                { userId: "u1", name: "", age: 30 },
                { userId: "u2", name: "Carl", age: 30 },
                { userId: "u1", name: "", age: 30 },
            ]);
            expect(await read()).toMatchObject({ name: "Deleted user", count: 2 });
            expect(await read("u2")).toMatchObject({ name: "Carl" });
            expect(await pendingRewrites()).toEqual([]);
        });

        it("handles events in several archives and in the event table at once", async () => {
            await publishOld("a", "b", "c", "d", "e", "f", "g");
            await archive();

            await forget();

            expect(names(1, 3)).toEqual(["", "", ""]);
            expect(names(4, 6)).toEqual(["", "", ""]);
            const stored = await query(
                "SELECT payload ->> 'name' AS name FROM event WHERE serial = 7;"
            );
            expect(stored).toEqual([{ name: "" }]);
        });

        it("keeps no personal data of archived events in the database", async () => {
            await publishOld("Alice", "Alice", "Alice");
            await archive();

            expect(await query("SELECT * FROM event_archive_gdpr;")).toEqual(
                [1, 2, 3].map(serial => ({
                    serial: String(serial),
                    name: "ArchiveRenamed",
                    ids: { userId: "u1" },
                    keys: expect.arrayContaining(["userId", "name", "age"]),
                }))
            );
        });

        it("succeeds while S3 is down, and the job replaces the data later", async () => {
            await publishOld("Alice", "Alice", "Alice");
            await archive();
            intercept = () => 403;

            await forget();

            expect(await read()).toMatchObject({ name: "Deleted user" });
            expect(names(1, 3)).toEqual(["Alice", "Alice", "Alice"]);
            expect(await pendingRewrites()).toEqual([1, 2, 3]);
            expect((await archive()).failed).toHaveLength(1);

            intercept = () => undefined;
            expect((await archive()).failed).toEqual([]);

            expect(names(1, 3)).toEqual(["", "", ""]);
            expect(await pendingRewrites()).toEqual([]);
        });

        it("replaces it in archives even if no new events are archived any more", async () => {
            await publishOld("Alice", "Alice", "Alice");
            await archive();
            intercept = () => 403;
            await forget();
            intercept = () => undefined;

            await archive({ olderThanDays: undefined });

            expect(names(1, 3)).toEqual(["", "", ""]);
        });

        it("fills new tables with the fallbacks before S3 is rewritten", async () => {
            await publishOld("Alice", "Alice", "Alice");
            await archive();
            intercept = method => (method === "PUT" ? 403 : undefined);
            await forget();
            expect(names(1, 3)).toEqual(["Alice", "Alice", "Alice"]);

            const seen: string[] = [];
            await fill(
                await newTable({
                    ...usersV2,
                    logic: (event: any, current: any) => {
                        seen.push(event.payloadFields.name);
                        return { name: event.payloadFields.name, count: (current?.count ?? 0) + 1 };
                    },
                })
            );

            expect(seen).toEqual(["", "", ""]);
        });

        it("replaces it in an archive which was uploaded but not completed", async () => {
            await publishOld("Alice", "Alice", "Alice");
            intercept = method => (method === "GET" ? 403 : undefined);
            await archive();
            expect(names(1, 3)).toEqual(["Alice", "Alice", "Alice"]);
            intercept = () => undefined;

            await forget();

            expect(names(1, 3)).toEqual(["", "", ""]);
        });

        it("copes with an archive which was started but never uploaded", async () => {
            await publishOld("Alice", "Alice", "Alice");
            intercept = () => 403;
            await archive();
            intercept = () => undefined;

            await forget();

            expect(objects.size).toBe(0);
            expect(await pendingRewrites()).toEqual([]);
            await archive();
            expect(names(1, 3)).toEqual(["", "", ""]);
        });

        it("does not archive the old data if it is invalidated during the upload", async () => {
            await publishOld("Alice", "Alice", "Alice");
            let invalidation: Promise<void> | undefined;
            intercept = async method => {
                if (method === "PUT" && !invalidation) {
                    // not awaited: after its commit it waits for the lock of the running job
                    invalidation = forget();
                    await vi.waitFor(async () => expect(await pendingRewrites()).toHaveLength(3));
                }
            };

            expect((await archive()).failed).toEqual([]);
            await invalidation;

            expect(invalidation).toBeDefined();
            expect(await storedSerials()).not.toContain(1);
            expect(names(1, 3)).toEqual(["", "", ""]);
        });

        it("finds personal data which only a later schema marks as such", async () => {
            const note = (author: string) => ({
                userId: "u1",
                authorId: author,
                note: "lives in Berlin",
            });
            await query(
                `INSERT INTO event (name, payload, created_at)
                    SELECT 'ArchiveNoted', $1::jsonb, '1900-01-01' FROM generate_series(1, 3);`,
                [JSON.stringify(note("a1"))]
            );
            await archive();
            expect(await query("SELECT * FROM event_archive_gdpr;")).toEqual([]);

            const authors: Projection = {
                name: "archiveAuthors",
                dataTableName: "archive_users_v2",
                fields: { note: "String" },
                upsert: { ArchiveNoted: "authorId" },
                gdpr: { note: "" },
                logic: (event: any) => ({ note: event.payloadFields.note }),
            };
            const target = await newTable(authors, [
                events[0]!,
                { ...events[1]!, gdpr: { note: { owner: "authorId", fallback: "" } } },
            ]);
            await fill(target);

            await forget("a1", target, "archiveAuthors");

            expect(archived(1, 3).map(e => e.payload)).toEqual(
                [1, 2, 3].map(() => ({ ...note("a1"), note: "" }))
            );
        });
    });

    describe("route", () => {
        const call = (token: string, method = "GET") => {
            const sq = newSequential(events, [users], [], config());
            return sq.schema.handleArchive(
                new Request("http://localhost", {
                    method,
                    headers: { authorization: `Bearer ${token}` },
                })
            );
        };

        it.each(["deploy-secret-which-is-long-enough", "cron-secret-which-is-long-enough!!"])(
            "archives with %s",
            async token => {
                await publishOld("a", "b", "c");

                const response = await call(token);

                expect(response.status).toBe(200);
                expect(await response.json()).toEqual({
                    archived: [{ tenantId, archives: 1 }],
                    failed: [],
                });
            }
        );

        it("needs a secret", async () => {
            await publishOld("a", "b", "c");

            expect((await call("wrong")).status).toBe(401);
            expect(await storedSerials()).toEqual([1, 2, 3]);
        });

        it("only allows GET and POST", async () => {
            expect((await call("deploy-secret-which-is-long-enough", "DELETE")).status).toBe(405);
        });

        it("answers with 500 if a tenant failed", async () => {
            await publishOld("a", "b", "c");
            intercept = () => 403;

            expect((await call("deploy-secret-which-is-long-enough")).status).toBe(500);
        });
    });
});
