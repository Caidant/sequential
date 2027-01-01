import { createServer, type Server } from "node:http";
import { type AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Caller } from "@/schema/types/permission";
import { archiveEvents } from "@/sequential/archive/archive";
import { encodeArchiveBlocks, EVENTS_PER_BLOCK } from "@/sequential/archive/events";
import { withConfig } from "@/sequential/config";
import type { SequentialConfig } from "@/sequential/configTypes";
import { migrate } from "@/sequential/db/migration";
import { runInTransaction } from "@/sequential/db/postgres";
import { applyEventsBatch, type ApplyEventsCursor } from "@/sequential/deploy/applyEvents";
import { createDataTables } from "@/sequential/deploy/dataTables";
import { publishEvent } from "@/sequential/events/publish";
import { ensureTenant } from "@/sequential/events/tenant";
import { invalidate } from "@/sequential/gdpr/invalidate";
import { PermissionError } from "@/sequential/permissions";
import type { DeploymentSchema, Projection } from "@/sequential/types";
import { decodeIndex, encodeIndex } from "./history";
import { getRowEvents } from "./read";

const root = { superuser: true } as const;
const reader: Caller = { scopes: ["users", "history:read"] };
const tenantId = "test_history";
const tenantDb = `s_${tenantId}`;

const events: DeploymentSchema["events"] = [
    {
        name: "HistoryRenamed",
        payloadFields: { userId: "ID", name: "String" },
        permissions: { read: ["history:read"] },
        gdpr: { name: { owner: "userId", fallback: "" } },
    },
    {
        name: "HistoryAudited",
        payloadFields: { userId: "ID", note: "String" },
        permissions: { read: ["audit"] },
    },
    // no read scope: only superusers see it
    { name: "HistoryTouched", payloadFields: { userId: "ID" } },
    {
        name: "HistoryRemoved",
        payloadFields: { userId: "ID" },
        permissions: { read: ["history:read"] },
    },
];

const users: Projection = {
    name: "historyUsers",
    dataTableName: "history_users",
    fields: { name: "String" },
    history: true,
    upsert: { HistoryRenamed: "userId", HistoryAudited: "userId", HistoryTouched: "userId" },
    delete: { HistoryRemoved: "userId" },
    gdpr: { name: "Deleted user" },
    permissions: { read: ["users"], invalidate: ["users"] },
    logic: (event: any, current: any) => ({
        name: event.name === "HistoryRenamed" ? event.payloadFields.name : (current?.name ?? ""),
    }),
};
const noHistory: Projection = {
    name: "historyPlain",
    dataTableName: "history_plain",
    fields: { name: "String" },
    upsert: { HistoryRenamed: "userId" },
    permissions: { read: ["users"] },
    logic: (event: any) => ({ name: event.payloadFields.name }),
};
const schema: DeploymentSchema = { events, projections: [users, noHistory] };

// An S3 which keeps the objects in memory
const objects = new Map<string, Buffer>();
let downloads: string[] = [];
let ranges: string[] = [];
let batchSize = 3;
let server: Server;
let endpoint: string;

function startS3() {
    server = createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on("data", chunk => chunks.push(chunk as Buffer));
        request.on("end", () => {
            const key = decodeURIComponent(request.url!.replace(/^\/test-bucket\//, ""));

            if (request.method === "PUT") {
                objects.set(key, Buffer.concat(chunks));
                response.writeHead(200).end();
            } else {
                downloads.push(key);
                ranges.push(request.headers.range ?? "");
                const object = objects.get(key);
                const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? "");

                response
                    .writeHead(object ? (range ? 206 : 200) : 404)
                    .end(range && object ? object.subarray(+range[1]!, +range[2]! + 1) : object);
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

// the archive job runs for all tenants of the database, so only events older than a century count
const config = (): SequentialConfig => ({
    database: { url: process.env.DATABASE_URL },
    deployments: { id: "test-history-publisher" },
    secrets: {
        deploy: "deploy-secret-which-is-long-enough",
        cron: "cron-secret-which-is-long-enough!!",
    },
    archive: {
        olderThanDays: 36_500,
        batchSize,
        s3: {
            bucket: "test-bucket",
            region: "eu-central-1",
            accessKeyId: "key",
            secretAccessKey: "secret",
            endpoint,
            prefix: "tests/",
        },
    },
});
const run = <T>(callback: () => Promise<T>) => withConfig(config(), callback);

const publish = (name: string, payloadFields: Record<string, unknown>) =>
    run(() => publishEvent(schema, tenantId, root, { name, payloadFields } as never));
const rename = (name: string, userId = "u1") => publish("HistoryRenamed", { userId, name });
const audit = (note: string, userId = "u1") => publish("HistoryAudited", { userId, note });
const remove = (userId = "u1") => publish("HistoryRemoved", { userId });

const history = (
    id = "u1",
    options?: { after?: number; limit?: number; direction?: "asc" | "desc" },
    caller: Caller = root,
    projectionName = "historyUsers",
    target = schema
) =>
    // oldest first, which most tests expect
    run(() =>
        getRowEvents(target, tenantId, caller, projectionName, id, { direction: "asc", ...options })
    );
const newestFirst = (
    id = "u1",
    options?: { after?: number; limit?: number; direction?: "asc" | "desc" }
) => run(() => getRowEvents(schema, tenantId, root, "historyUsers", id, options));
const serials = async (...args: Parameters<typeof history>) =>
    (await history(...args)).events.map(event => event.serial);

const query = (sql: string, values: unknown[] = []) =>
    run(() => runInTransaction(tenantDb, async db => (await db.query(sql, values)).rows));
const makeOld = () => query("UPDATE event SET created_at = '1900-01-01';");
const archive = () => run(() => archiveEvents(events));
const storedHistory = async () =>
    (await query("SELECT serial FROM projection_row_event ORDER BY serial;")).map(row =>
        Number(row.serial)
    );

const storedArchives = async () =>
    (
        await query(
            "SELECT data_table_name, row_id, archive_first FROM projection_row_archive ORDER BY row_id, archive_first;"
        )
    ).map(row => [row.data_table_name, row.row_id, Number(row.archive_first)]);

const key = (first: number, last: number, extension = "jsonl.gz") =>
    `tests/${tenantId}/events/${String(first).padStart(19, "0")}-${String(last).padStart(19, "0")}.${extension}`;

async function fill(target: DeploymentSchema) {
    await run(async () => {
        let cursor: ApplyEventsCursor | null | undefined;

        do {
            cursor = await applyEventsBatch(target, cursor ?? { tenantIds: [tenantId] }, 1000);
        } while (cursor);
    });
}

const usersV2: Projection = { ...users, dataTableName: "history_users_v2" };

async function cleanUp() {
    await run(() =>
        runInTransaction("sequential", async db => {
            await db.query("DELETE FROM projection_deployment_done WHERE tenant_id = $1;", [
                tenantId,
            ]);
            await db.query("DELETE FROM tenant WHERE id = $1;", [tenantId]);
        })
    );
}

describe("history of a row", () => {
    beforeAll(async () => {
        await startS3();
        await run(migrate);
    });

    beforeEach(async () => {
        objects.clear();
        downloads = [];
        ranges = [];
        batchSize = 3;
        await cleanUp();
        await run(() => ensureTenant(tenantId));
        await query(
            `DROP TABLE IF EXISTS history_users, history_users_v2, history_plain, event, projection_progress,
                projection_gdpr_event, projection_row_event, projection_row_archive, event_archive, event_archive_gdpr, event_archive_rewrite;`
        );
        await run(() =>
            runInTransaction("sequential", async db => {
                await createDataTables(db, schema);

                for (const projection of schema.projections) {
                    await db.query(
                        "INSERT INTO projection_deployment_done (data_table_name, tenant_id) VALUES ($1, $2);",
                        [projection.dataTableName, tenantId]
                    );
                }
            })
        );
    });

    afterAll(async () => {
        await cleanUp();
        server.close();
    });

    describe("reading", () => {
        it("lists the events of the row, oldest first, and only of this row", async () => {
            await rename("a");
            await rename("other", "u2");
            await audit("checked");
            await rename("b");

            const result = await history();

            expect(result.next).toBeNull();
            expect(result.events).toEqual([
                {
                    serial: 1,
                    name: "HistoryRenamed",
                    payloadFields: { userId: "u1", name: "a" },
                    createdAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/),
                },
                expect.objectContaining({
                    serial: 3,
                    name: "HistoryAudited",
                    payloadFields: { userId: "u1", note: "checked" },
                }),
                expect.objectContaining({ serial: 4, payloadFields: { userId: "u1", name: "b" } }),
            ]);
            expect(await serials("u2")).toEqual([2]);
        });

        it("is empty for a row which does not exist", async () => {
            await rename("a");

            expect(await history("missing")).toEqual({ events: [], next: null });
        });

        it("is empty once the row is deleted", async () => {
            await rename("a");
            await remove();

            expect(await history()).toEqual({ events: [], next: null });
        });

        it("keeps the events from before a deletion if the id is used again", async () => {
            await rename("a");
            await remove();
            await rename("b");

            expect(await serials()).toEqual([1, 2, 3]);
        });

        it("does not list an event twice which was applied twice", async () => {
            await rename("a");
            await run(() =>
                runInTransaction(tenantDb, db =>
                    db.query("UPDATE history_users SET last_serial = 0;")
                )
            );
            await fill({ events, projections: [users] });

            expect(await serials()).toEqual([1]);
        });

        it("fails for a projection without history", async () => {
            await rename("a");

            await expect(history("u1", undefined, root, "historyPlain")).rejects.toThrow(
                "projection 'historyPlain' has no history"
            );
            await expect(history("u1", undefined, root, "unknown")).rejects.toThrow(
                "projection 'unknown' does not exist"
            );
        });

        it("tracks nothing for a projection without history", async () => {
            await rename("a");

            expect(
                await query(
                    "SELECT * FROM projection_row_event WHERE data_table_name = 'history_plain';"
                )
            ).toEqual([]);
        });

        it.each([{ limit: 0 }, { limit: 1001 }, { limit: 1.5 }, { after: -1 }, { after: 0.5 }])(
            "rejects the options %j",
            async options => {
                await expect(history("u1", options)).rejects.toThrow();
            }
        );
    });

    describe("pages", () => {
        it("continues after the last serial of a page", async () => {
            for (const name of ["a", "b", "c", "d", "e"]) {
                await rename(name);
            }

            const first = await history("u1", { limit: 2 });
            expect(first.events.map(e => e.serial)).toEqual([1, 2]);
            expect(first.next).toBe(2);

            const second = await history("u1", { limit: 2, after: first.next! });
            expect(second.events.map(e => e.serial)).toEqual([3, 4]);

            const last = await history("u1", { limit: 2, after: second.next! });
            expect(last.events.map(e => e.serial)).toEqual([5]);
            expect(last.next).toBeNull();
        });

        it("has no next page if the last one is full", async () => {
            await rename("a");
            await rename("b");

            expect((await history("u1", { limit: 2 })).next).toBeNull();
        });
    });

    describe("direction", () => {
        it("lists the newest events first by default", async () => {
            for (const name of ["a", "b", "c"]) {
                await rename(name);
            }

            expect((await newestFirst()).events.map(e => e.serial)).toEqual([3, 2, 1]);
            expect(
                (await newestFirst("u1", { direction: "desc" })).events.map(e => e.serial)
            ).toEqual([3, 2, 1]);
        });

        it("pages backwards with the next of the previous page", async () => {
            for (const name of ["a", "b", "c", "d", "e"]) {
                await rename(name);
            }

            const first = await newestFirst("u1", { limit: 2 });
            expect(first.events.map(e => e.serial)).toEqual([5, 4]);
            expect(first.next).toBe(4);

            const second = await newestFirst("u1", { limit: 2, after: first.next! });
            expect(second.events.map(e => e.serial)).toEqual([3, 2]);

            const last = await newestFirst("u1", { limit: 2, after: second.next! });
            expect(last.events.map(e => e.serial)).toEqual([1]);
            expect(last.next).toBeNull();
        });

        it("is not shifted by events which are published meanwhile", async () => {
            for (const name of ["a", "b", "c"]) {
                await rename(name);
            }
            const first = await newestFirst("u1", { limit: 2 });
            await rename("d");

            expect(
                (await newestFirst("u1", { limit: 2, after: first.next! })).events.map(
                    e => e.serial
                )
            ).toEqual([1]);
        });

        it("rejects an unknown direction", async () => {
            await expect(newestFirst("u1", { direction: "up" as never })).rejects.toThrow(
                "direction"
            );
        });

        it("reads recent pages without S3 and the archive only for old ones", async () => {
            for (let i = 1; i <= 7; i++) {
                await rename(`n${i}`);
            }
            await makeOld();
            await rename("n8");
            await rename("n9");
            await archive();
            downloads = [];

            // 7 to 9 are in the database, the archives are 1-3 and 4-6
            const recent = await newestFirst("u1", { limit: 2 });
            expect(recent.events.map(e => e.serial)).toEqual([9, 8]);
            expect(downloads).toEqual([]);

            const older = await newestFirst("u1", { limit: 3, after: recent.next! });
            expect(older.events.map(e => e.serial)).toEqual([7, 6, 5]);
            expect(older.events[0]!.payloadFields).toEqual({ userId: "u1", name: "n7" });
            const oldest = await newestFirst("u1", { limit: 10, after: older.next! });
            expect(oldest.events.map(e => e.serial)).toEqual([4, 3, 2, 1]);
            expect(oldest.next).toBeNull();
        });

        it("merges the database and the archives of a table which was filled later", async () => {
            await rename("a");
            await audit("x");
            await rename("other", "u2");
            await makeOld();
            await rename("b");
            await archive();

            const target = { events, projections: [usersV2] };
            await run(() => runInTransaction("sequential", db => createDataTables(db, target)));
            await fill(target);

            const result = await run(() =>
                getRowEvents(target, tenantId, root, "historyUsers", "u1")
            );

            expect(result.events.map(e => e.serial)).toEqual([4, 2, 1]);
        });
    });

    describe("permissions", () => {
        it("fails for a caller who may not read the row", async () => {
            await rename("a");

            await expect(history("u1", undefined, { scopes: ["history:read"] })).rejects.toThrow(
                PermissionError
            );
        });

        it("leaves out the events whose read scope the caller does not have", async () => {
            await rename("a");
            await audit("checked");
            await publish("HistoryTouched", { userId: "u1" });
            await rename("b");

            expect(await serials("u1", undefined, reader)).toEqual([1, 4]);
            expect(await serials("u1", undefined, { scopes: ["users", "audit"] })).toEqual([2]);
            expect(await serials("u1", undefined, root)).toEqual([1, 2, 3, 4]);
        });

        it("tells where to continue if events of a page are left out", async () => {
            await audit("x");
            await audit("y");
            await rename("a");

            const page = await history("u1", { limit: 2 }, reader);

            expect(page.events).toEqual([]);
            expect(page.next).toBe(2);
            expect((await history("u1", { after: page.next! }, reader)).events).toHaveLength(1);
        });
    });

    describe("rebuilding", () => {
        it("gives a new table the history of all past events", async () => {
            await rename("a");
            await audit("x");
            await rename("other", "u2");
            await remove("u2");
            await rename("b");
            await run(() =>
                runInTransaction("sequential", db =>
                    createDataTables(db, {
                        events,
                        projections: [usersV2],
                    })
                )
            );
            await fill({ events, projections: [usersV2] });

            const target = { events, projections: [usersV2] };
            expect(await serials("u1", undefined, root, "historyUsers", target)).toEqual([1, 2, 5]);
            // u2 is deleted, so it is not readable, but its events are kept
            expect(
                (
                    await query(
                        "SELECT serial FROM projection_row_event WHERE data_table_name = 'history_users_v2' AND row_id = 'u2' ORDER BY serial;"
                    )
                ).map(row => Number(row.serial))
            ).toEqual([3, 4]);
            // the other table is not changed by it
            expect(await serials()).toEqual([1, 2, 5]);
        });
    });

    describe("archive", () => {
        it("moves the rows of archived events to S3 and keeps the history readable", async () => {
            await rename("a");
            await audit("x");
            await rename("other", "u2");
            await makeOld();
            await rename("b");
            await archive();

            expect(await storedHistory()).toEqual([4]);
            expect(await storedArchives()).toEqual([
                ["history_users", "u1", 1],
                ["history_users", "u2", 1],
            ]);

            const { rows } = decodeIndex(objects.get(key(1, 3, "rows.json.gz"))!);
            expect(rows).toEqual({ history_users: { u1: [1, 2], u2: [3] } });

            const result = await history();
            expect(result.events.map(e => [e.serial, e.name])).toEqual([
                [1, "HistoryRenamed"],
                [2, "HistoryAudited"],
                [4, "HistoryRenamed"],
            ]);
            expect(result.events[0]).toEqual(
                expect.objectContaining({
                    payloadFields: { userId: "u1", name: "a" },
                    createdAt: "1900-01-01T00:00:00Z",
                })
            );
        });

        // ids can come from clients, and these are properties of every object
        it.each(["constructor", "__proto__", "toString"])(
            "archives a row with the id '%s'",
            async id => {
                await rename("a", id);
                await rename("other", "u2");
                await rename("b", id);
                await makeOld();

                expect(await archive()).toMatchObject({ failed: [] });
                expect(await storedHistory()).toEqual([]);
                expect(await serials(id)).toEqual([1, 3]);
                expect(await serials("u2")).toEqual([2]);
            }
        );

        it("pages over archives and the database", async () => {
            for (const name of ["a", "b", "c", "d", "e", "f", "g"]) {
                await rename(name);
            }
            await makeOld();
            await archive();

            expect(await storedHistory()).toEqual([7]);

            const first = await history("u1", { limit: 4 });
            expect(first.events.map(e => e.serial)).toEqual([1, 2, 3, 4]);
            expect(first.next).toBe(4);

            const second = await history("u1", { limit: 4, after: 4 });
            expect(second.events.map(e => e.serial)).toEqual([5, 6, 7]);
            expect(second.next).toBeNull();
        });

        it("respects the read scopes of archived events", async () => {
            await rename("a");
            await audit("x");
            await rename("b");
            await makeOld();
            await archive();

            expect(await serials("u1", undefined, reader)).toEqual([1, 3]);
        });

        it("shows invalidated values of archived events", async () => {
            await rename("secret");
            await rename("x", "u2");
            await rename("y", "u2");
            await makeOld();
            await archive();
            await run(() => invalidate(schema, tenantId, root, "historyUsers", "u1"));

            const [event] = (await history()).events;

            expect(event!.payloadFields).toEqual({ userId: "u1", name: "" });
        });

        it("lists the events of a table which is filled after they were archived", async () => {
            await rename("a");
            await audit("x");
            await rename("other", "u2");
            await makeOld();
            await rename("b");
            await archive();

            const target = { events, projections: [usersV2] };
            await run(() => runInTransaction("sequential", db => createDataTables(db, target)));
            await fill(target);

            expect(await serials("u1", undefined, root, "historyUsers", target)).toEqual([1, 2, 4]);
            // the first table is not touched
            expect(await serials()).toEqual([1, 2, 4]);
        });

        it("lists only the database for archives from before there was a history", async () => {
            await rename("a");
            await rename("b");
            await rename("c");
            await makeOld();
            await rename("d");
            await archive();
            // as if it was archived by a version without history
            await query("DELETE FROM projection_row_archive;");
            objects.delete(key(1, 3, "rows.json.gz"));

            expect(await serials()).toEqual([4]);
        });

        describe("of many events", () => {
            const total = 2 * EVENTS_PER_BLOCK + 5;

            // u2 has one event in the middle block, all others belong to u1
            async function publishMany() {
                batchSize = total;

                for (let i = 1; i <= total; i++) {
                    await rename(`n${i}`, i === EVENTS_PER_BLOCK + 50 ? "u2" : "u1");
                }

                await makeOld();
                await archive();
                downloads = [];
                ranges = [];
            }

            it("reads the event of a row from its block only", async () => {
                await publishMany();

                const [event] = (await history("u2")).events;

                expect(event).toEqual(
                    expect.objectContaining({
                        serial: EVENTS_PER_BLOCK + 50,
                        payloadFields: { userId: "u2", name: `n${EVENTS_PER_BLOCK + 50}` },
                    })
                );

                const archiveKey = key(1, total);
                const [range] = ranges.filter((_, i) => downloads[i] === archiveKey) as [string];
                const [offset, last] = range.replace("bytes=", "").split("-").map(Number) as [
                    number,
                    number,
                ];

                expect(last - offset + 1).toBeLessThan(objects.get(archiveKey)!.length / 2);
                expect(downloads.filter(download => download === archiveKey)).toHaveLength(1);
            });

            it("reads the events of several blocks", async () => {
                await publishMany();

                const result = await history("u1", { limit: 1000 });

                expect(result.events).toHaveLength(total - 1);
                expect(result.events.at(-1)!.payloadFields).toEqual({
                    userId: "u1",
                    name: `n${total}`,
                });
                // every block of the archive once
                expect(downloads.filter(download => download === key(1, total))).toHaveLength(3);
            });

            it("reads the whole archive if its index is outdated", async () => {
                await publishMany();
                const indexKey = key(1, total, "rows.json.gz");
                const index = decodeIndex(objects.get(indexKey)!);
                objects.set(
                    indexKey,
                    encodeIndex({
                        ...index,
                        blocks: index.blocks.map(block => ({ ...block, offset: block.offset + 3 })),
                    })
                );

                const [event] = (await history("u2")).events;

                expect(event!.serial).toBe(EVENTS_PER_BLOCK + 50);
                expect(ranges.some(range => range === "")).toBe(true);
            });

            it("reads the whole archive if it has no index of blocks", async () => {
                await publishMany();
                const indexKey = key(1, total, "rows.json.gz");
                const index = decodeIndex(objects.get(indexKey)!);
                objects.set(indexKey, encodeIndex({ ...index, blocks: [] }));

                expect((await history("u2")).events.map(e => e.serial)).toEqual([
                    EVENTS_PER_BLOCK + 50,
                ]);
            });

            it("keeps the index of an archive which is rewritten by an invalidation", async () => {
                await publishMany();
                await run(() => invalidate(schema, tenantId, root, "historyUsers", "u2"));

                const archiveKey = key(1, total);
                const index = decodeIndex(objects.get(indexKey())!);
                const expected = encodeArchiveBlocks(
                    (await import("@/sequential/archive/events")).decodeArchive(
                        objects.get(archiveKey)!
                    )
                );

                expect(index.blocks).toEqual(expected.blocks);
                ranges = [];

                const [event] = (await history("u2")).events;
                expect(event!.payloadFields).toEqual({ userId: "u2", name: "" });
                expect(ranges.some(range => range.startsWith("bytes="))).toBe(true);
            });

            function indexKey() {
                return key(1, total, "rows.json.gz");
            }
        });

        it("downloads only the archives which have events of the row", async () => {
            // u1 is in the first and third archive, u2 only in the second
            for (const [name, id] of [
                ["a", "u1"],
                ["b", "u1"],
                ["c", "u1"],
                ["d", "u2"],
                ["e", "u2"],
                ["f", "u2"],
                ["g", "u1"],
                ["h", "u1"],
                ["i", "u1"],
                ["j", "u1"],
            ] as const) {
                await rename(name, id);
            }
            await makeOld();
            await archive();
            downloads = [];

            expect(await serials("u1")).toEqual([1, 2, 3, 7, 8, 9, 10]);
            expect(downloads.filter(download => download.includes("0000000000000000004-"))).toEqual(
                []
            );
            expect(downloads).toHaveLength(4);

            downloads = [];
            expect(await serials("u2")).toEqual([4, 5, 6]);
            expect(downloads.sort()).toEqual([key(4, 6), key(4, 6, "rows.json.gz")]);
        });

        it("only downloads what a page needs", async () => {
            for (const name of ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l"]) {
                await rename(name);
            }
            await makeOld();
            await archive();
            downloads = [];

            expect(await serials("u1", { limit: 2 })).toEqual([1, 2]);
            // the rows of the first four archives, the events of the first
            expect(downloads).toHaveLength(5);
        });

        it("does not archive a row twice if the archive is repeated", async () => {
            for (const name of ["a", "b", "c", "d", "e", "f"]) {
                await rename(name);
            }
            await makeOld();
            await archive();
            await archive();

            expect(await serials()).toEqual([1, 2, 3, 4, 5, 6]);
            expect(await storedHistory()).toEqual([]);
        });
    });
});
