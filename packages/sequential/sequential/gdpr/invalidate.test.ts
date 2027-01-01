import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { newSequential } from "@/index";
import type { Caller } from "@/schema/types/permission";
import { projectionDataById } from "@/sequential/data";
import { migrate } from "@/sequential/db/migration";
import { runInTransaction } from "@/sequential/db/postgres";
import { applyEventsBatch, type ApplyEventsCursor } from "@/sequential/deploy/applyEvents";
import { createDataTables } from "@/sequential/deploy/dataTables";
import { promote, rollback } from "@/sequential/deploySchema";
import { command, publishEvent } from "@/sequential/events/publish";
import { ensureTenant } from "@/sequential/events/tenant";
import { handleEventWebhook } from "@/sequential/events/webhook";
import { PermissionError } from "@/sequential/permissions";
import { storeSchema } from "@/sequential/persistence/schema";
import type { DeploymentSchema, Projection } from "@/sequential/types";
import { invalidate } from "./invalidate";
import { INVALIDATION_EVENT_NAME } from "./tracking";

const root = { superuser: true } as const;
const tenantId = "test_gdpr";
const tenantDb = `s_${tenantId}`;
const deploymentIds = ["test-gdpr-a", "test-gdpr-b"] as const;

const events: DeploymentSchema["events"] = [
    {
        name: "GdprRenamed",
        payloadFields: { userId: "ID", teamId: "ID", name: "String", age: "Int" },
        gdpr: { name: { owner: "userId", fallback: "" } },
    },
    {
        name: "GdprTransfer",
        payloadFields: { fromId: "ID", toId: "ID", fromName: "String", toName: "String" },
        gdpr: {
            fromName: { owner: "fromId", fallback: "" },
            toName: { owner: "toId", fallback: "" },
        },
    },
    { name: "GdprSeen", payloadFields: { userId: "ID" } },
    { name: "GdprRemoved", payloadFields: { userId: "ID" } },
];

const users: Projection = {
    name: "gdprUsers",
    dataTableName: "gdpr_users",
    fields: { name: "String", visits: "Int", orgId: "ID|Null" },
    upsert: { GdprRenamed: "userId", GdprTransfer: "fromId", GdprSeen: "userId" },
    delete: { GdprRemoved: "userId" },
    gdpr: { name: "Deleted user" },
    permissions: { invalidate: ["gdpr"] },
    logic: (event: any, current: any) => ({
        name: event.payloadFields.name ?? event.payloadFields.fromName ?? current?.name ?? "",
        visits: (current?.visits ?? 0) + 1,
        orgId: "o1",
    }),
};
const recipients: Projection = {
    name: "gdprRecipients",
    dataTableName: "gdpr_recipients",
    fields: { name: "String" },
    upsert: { GdprTransfer: "toId" },
    gdpr: { name: "Deleted recipient" },
    logic: (event: any) => ({ name: event.payloadFields.toName }),
};
const teams: Projection = {
    name: "gdprTeams",
    dataTableName: "gdpr_teams",
    fields: { memberNames: { elementType: "String" }, size: "Int" },
    upsert: { GdprRenamed: "teamId" },
    gdpr: { memberNames: [] },
    logic: (event: any, current: any) => ({
        memberNames: [...(current?.memberNames ?? []), event.payloadFields.name],
        size: (current?.size ?? 0) + 1,
    }),
};
const schema: DeploymentSchema = { events, projections: [users, recipients, teams] };

// the same users in the table of another deployment, with a fallback of its own
const otherUsers: Projection = {
    ...users,
    dataTableName: "gdpr_users_v2",
    gdpr: { name: "Removed" },
};
const otherSchema: DeploymentSchema = { events, projections: [otherUsers] };

const allTables = "gdpr_users, gdpr_recipients, gdpr_teams, gdpr_users_v2";

const renamed = (name: string, userId = "u1", teamId = "t1") => ({
    name: "GdprRenamed",
    payloadFields: { userId, teamId, name, age: 30 },
});
const publish = (name: string, userId?: string, teamId?: string) =>
    publishEvent(schema, tenantId, root, renamed(name, userId, teamId));
const transfer = () =>
    publishEvent(schema, tenantId, root, {
        name: "GdprTransfer",
        payloadFields: { fromId: "u1", toId: "u2", fromName: "Alice", toName: "Bob" },
    });
const run = (projectionName = "gdprUsers", id = "u1", caller: Caller = root) =>
    invalidate(schema, tenantId, caller, projectionName, id);

const read = (projectionName: string, id: string) =>
    projectionDataById(schema, tenantId, root, projectionName, id);
const storedEvents = () =>
    runInTransaction(tenantDb, async db => {
        const result = await db.query("SELECT name, payload FROM event ORDER BY serial;");
        return result.rows as { name: string; payload: any }[];
    });
/** everything which is stored for the tenant */
const dump = () =>
    runInTransaction(tenantDb, async db => {
        let text = JSON.stringify(await storedEvents());

        for (const table of allTables.split(", ")) {
            const exists = await db.query("SELECT to_regclass($1) AS name;", [table]);
            if (exists.rows[0].name) {
                text += JSON.stringify((await db.query(`SELECT * FROM ${table};`)).rows);
            }
        }

        return text;
    });

async function markDone(projections: Projection[]) {
    await runInTransaction("sequential", async db => {
        for (const projection of projections) {
            await db.query(
                "INSERT INTO projection_deployment_done (data_table_name, tenant_id) VALUES ($1, $2);",
                [projection.dataTableName, tenantId]
            );
        }
    });
}

async function deployOther() {
    await runInTransaction("sequential", async db => {
        await createDataTables(db, otherSchema);
        await storeSchema(db, otherSchema, deploymentIds[1], "http://localhost/webhook");
    });
}

async function fill(target: DeploymentSchema, batchSize = 1000) {
    let cursor: ApplyEventsCursor | null | undefined;

    do {
        cursor = await applyEventsBatch(target, cursor ?? { tenantIds: [tenantId] }, batchSize);
    } while (cursor);
}

async function cleanUp() {
    await runInTransaction("sequential", async db => {
        await db.query("DELETE FROM deployment WHERE id = ANY($1);", [deploymentIds]);
        await db.query("DELETE FROM projection_deployment_done WHERE tenant_id = $1;", [tenantId]);
        await db.query("DELETE FROM tenant WHERE id = $1;", [tenantId]);
    });
}

describe("invalidate", () => {
    beforeAll(async () => {
        vi.stubEnv("SEQUENTIAL_WEBHOOK_SECRET", "test-secret-which-is-long-enough!!");
        await migrate();
    });

    beforeEach(async () => {
        await cleanUp();
        await ensureTenant(tenantId);
        await runInTransaction(tenantDb, db =>
            db.query(
                `DROP TABLE IF EXISTS ${allTables}, event, projection_progress, projection_gdpr_event;`
            )
        );
        await runInTransaction("sequential", db => createDataTables(db, schema));
        await markDone(schema.projections);
    });

    afterAll(async () => {
        await cleanUp();
        vi.unstubAllEnvs();
    });

    describe("events", () => {
        it("replaces the personal fields of the events of the row and keeps the others", async () => {
            await publish("Alice");
            await publish("Alicia");
            await run();

            expect((await storedEvents()).slice(0, 2).map(e => e.payload)).toEqual([
                { userId: "u1", teamId: "t1", name: "", age: 30 },
                { userId: "u1", teamId: "t1", name: "", age: 30 },
            ]);
        });

        it("leaves no trace in events or rows", async () => {
            await publish("Alice");
            await run();

            expect(await dump()).not.toContain("Alice");
        });

        it("does not touch the events of other rows", async () => {
            await publish("Alice");
            await publish("Carl", "u3", "t3");
            await run();

            expect((await storedEvents())[1]!.payload.name).toBe("Carl");
            expect(await read("gdprUsers", "u3")).toMatchObject({ name: "Carl" });
            expect(await read("gdprTeams", "t3")).toMatchObject({ memberNames: ["Carl"] });
        });

        it("appends an invalidation event without personal data", async () => {
            await publish("Alice");
            await run();

            expect((await storedEvents()).at(-1)).toEqual({
                name: INVALIDATION_EVENT_NAME,
                payload: { events: [{ serial: expect.any(Number), skipIds: [] }] },
            });
        });

        it("only replaces the fields of the owner if an event has data of several", async () => {
            await transfer();
            await run();

            expect((await storedEvents())[0]!.payload).toEqual({
                fromId: "u1",
                toId: "u2",
                fromName: "",
                toName: "Bob",
            });
            expect(await read("gdprUsers", "u1")).toMatchObject({ name: "Deleted user" });
            expect(await read("gdprRecipients", "u2")).toMatchObject({ name: "Bob" });
        });

        it("lets the other owner of an event invalidate their data later", async () => {
            await transfer();
            await run();
            await run("gdprRecipients", "u2");

            expect(await read("gdprRecipients", "u2")).toMatchObject({
                name: "Deleted recipient",
            });
            expect(await dump()).not.toMatch(/Alice|Bob/);
        });

        it("does not add a field which the event was stored without", async () => {
            await runInTransaction(tenantDb, async db => {
                await db.query(
                    `INSERT INTO event (name, payload) VALUES ('GdprRenamed', '{"userId":"u1"}');`
                );
                await db.query("INSERT INTO projection_gdpr_event VALUES ('gdpr_users', 'u1', 1);");
            });
            await run();

            expect((await storedEvents())[0]!.payload).toEqual({ userId: "u1" });
        });

        it("replaces fields which only another deployment knows to be personal", async () => {
            const newer: DeploymentSchema = {
                events: [
                    {
                        ...events[0]!,
                        gdpr: { ...events[0]!.gdpr, age: { owner: "userId", fallback: 0 } },
                    },
                ],
                projections: [],
            };
            await runInTransaction("sequential", db =>
                storeSchema(db, newer, deploymentIds[1], "")
            );
            await publish("Alice");
            await run();

            expect((await storedEvents())[0]!.payload.age).toBe(0);
        });
    });

    describe("rows", () => {
        it("sets the gdpr fields to their fallback and keeps the others", async () => {
            await publish("Alice");
            await run();

            expect(await read("gdprUsers", "u1")).toEqual({
                id: "u1",
                name: "Deleted user",
                visits: 1,
                orgId: "o1",
            });
        });

        it("resets the gdpr fields of other rows the events were applied to", async () => {
            await publish("Alice");
            await run();

            expect(await read("gdprTeams", "t1")).toEqual({
                id: "t1",
                memberNames: [],
                size: 1,
            });
        });

        it("can invalidate a row which was deleted", async () => {
            await publish("Alice");
            await publishEvent(schema, tenantId, root, {
                name: "GdprRemoved",
                payloadFields: { userId: "u1" },
            });
            await run();

            expect(await read("gdprUsers", "u1")).toBeNull();
            expect(await dump()).not.toContain("Alice");
        });

        it("only tracks events which have personal data", async () => {
            await publishEvent(schema, tenantId, root, {
                name: "GdprSeen",
                payloadFields: { userId: "u1" },
            });

            const tracked = await runInTransaction(tenantDb, db =>
                db.query("SELECT * FROM projection_gdpr_event;")
            );
            expect(tracked.rows).toEqual([]);
        });

        it("stores and shows personal data which is published afterwards", async () => {
            await publish("Alice");
            await run();
            await publish("Alicia");

            expect(await read("gdprUsers", "u1")).toMatchObject({ name: "Alicia" });
            expect((await storedEvents()).at(-1)!.payload.name).toBe("Alicia");
        });

        it("does not reset rows again for events which were invalidated before", async () => {
            await publish("Alice");
            await run();
            await publish("Carl", "u3", "t1");
            await publish("Alicia", "u1", "t2");
            await run();

            // t1 was touched by the first event of u1, but not by the new one
            expect(await read("gdprTeams", "t1")).toMatchObject({ memberNames: ["Carl"] });
            expect(await read("gdprTeams", "t2")).toMatchObject({ memberNames: [] });
        });

        it("does nothing without events with personal data", async () => {
            await publishEvent(schema, tenantId, root, {
                name: "GdprSeen",
                payloadFields: { userId: "u1" },
            });
            await run();

            expect((await storedEvents()).map(e => e.name)).toEqual(["GdprSeen"]);
        });

        it("does nothing for a tenant without a database", async () => {
            await runInTransaction("sequential", db =>
                db.query(
                    "INSERT INTO projection_deployment_done (data_table_name, tenant_id) VALUES ('gdpr_users', 'test_gdpr_unknown') ON CONFLICT DO NOTHING;"
                )
            );

            await expect(
                invalidate(schema, "test_gdpr_unknown", root, "gdprUsers", "u1")
            ).resolves.toBeUndefined();

            await runInTransaction("sequential", db =>
                db.query(
                    "DELETE FROM projection_deployment_done WHERE tenant_id = 'test_gdpr_unknown';"
                )
            );
        });
    });

    describe("failures", () => {
        it("rejects an unknown projection", async () => {
            await expect(run("nope")).rejects.toThrow("does not exist 'nope'");
        });

        it("rejects while the table of the projection is not filled", async () => {
            await publish("Alice");
            await runInTransaction("sequential", db =>
                db.query("DELETE FROM projection_deployment_done WHERE tenant_id = $1;", [tenantId])
            );

            await expect(run()).rejects.toThrow("is not filled yet");
            expect(await dump()).toContain("Alice");
        });

        it("changes nothing at all if one of the tables cannot be changed", async () => {
            await deployOther();
            await markDone([otherUsers]);
            await publish("Alice");
            await runInTransaction(tenantDb, db =>
                db.query(
                    `INSERT INTO gdpr_users_v2 VALUES ('u1', 'Alice', 1, 'o1', 1);
                    INSERT INTO projection_gdpr_event VALUES ('gdpr_users_v2', 'u1', 1);
                    ALTER TABLE gdpr_users_v2 ADD CHECK (name <> 'Removed');`
                )
            );
            const before = await dump();

            await expect(run()).rejects.toThrow(/check constraint/);
            expect(await dump()).toBe(before);
        });
    });

    describe("permissions", () => {
        it("rejects a caller without the invalidate scope", async () => {
            await publish("Alice");

            await expect(run("gdprUsers", "u1", { scopes: ["other"] })).rejects.toThrow(
                PermissionError
            );
            expect(await dump()).toContain("Alice");
        });

        it("allows a caller with the invalidate scope", async () => {
            await publish("Alice");
            await run("gdprUsers", "u1", { scopes: ["gdpr"] });

            expect(await dump()).not.toContain("Alice");
        });

        it("only allows superusers without configured scopes", async () => {
            await expect(run("gdprTeams", "t1", { scopes: ["gdpr"] })).rejects.toThrow(
                PermissionError
            );
        });

        it("applies the restrictions by claims", async () => {
            const restricted: DeploymentSchema = {
                events,
                projections: [
                    {
                        ...users,
                        permissions: {
                            invalidate: ["gdpr"],
                            restrict: [{ claim: "org", matchesField: "orgId" }],
                        },
                    },
                    recipients,
                    teams,
                ],
            };
            const as = (org: string) => ({ scopes: ["gdpr"], claims: { org } });
            await publish("Alice");

            await expect(
                invalidate(restricted, tenantId, as("o2"), "gdprUsers", "u1")
            ).rejects.toThrow(PermissionError);
            expect(await dump()).toContain("Alice");

            await invalidate(restricted, tenantId, as("o1"), "gdprUsers", "u1");
            expect(await dump()).not.toContain("Alice");
        });
    });

    describe("other deployments", () => {
        it("resets their tables with their own fallbacks", async () => {
            await deployOther();
            await markDone([otherUsers]);
            await publish("Alice");
            // what the webhook of the other deployment does with the event
            await handleEventWebhook(
                otherSchema,
                new Request("http://localhost/webhook", {
                    method: "POST",
                    headers: { authorization: "Bearer test-secret-which-is-long-enough!!" },
                    body: JSON.stringify({
                        tenantId,
                        event: { ...renamed("Alice"), serial: 1 },
                        appliedDataTableNames: [],
                    }),
                })
            );
            await run();

            expect(
                await projectionDataById(otherSchema, tenantId, root, "gdprUsers", "u1")
            ).toMatchObject({ name: "Removed" });
            expect(await dump()).not.toContain("Alice");
        });
    });

    describe("replay", () => {
        it.each([1, 2, 1000])(
            "fills a new table with the same result, in batches of %i",
            async batchSize => {
                await publish("Alice");
                await run();
                await deployOther();
                await fill(otherSchema, batchSize);

                expect(
                    await projectionDataById(otherSchema, tenantId, root, "gdprUsers", "u1")
                ).toMatchObject({ name: "Removed", visits: 1 });
            }
        );

        it.each([1, 1000])(
            "shows what was published after the invalidation, in batches of %i",
            async batchSize => {
                await publish("Alice");
                await run();
                await publish("Alicia");
                await deployOther();
                await fill(otherSchema, batchSize);

                expect(
                    await projectionDataById(otherSchema, tenantId, root, "gdprUsers", "u1")
                ).toMatchObject({ name: "Alicia", visits: 2 });
            }
        );

        it("tracks the events while filling, so that they can be invalidated later", async () => {
            await publish("Alice");
            await deployOther();
            await fill(otherSchema);

            await invalidate(otherSchema, tenantId, root, "gdprUsers", "u1");

            expect(
                await projectionDataById(otherSchema, tenantId, root, "gdprUsers", "u1")
            ).toMatchObject({ name: "Removed" });
            expect((await storedEvents())[0]!.payload.name).toBe("");
        });

        it("removes the data from a table which is only partly filled", async () => {
            await publish("Alice");
            await publish("Carl", "u3", "t3");
            await deployOther();
            // only the first event, the table is not done
            await applyEventsBatch(otherSchema, { tenantIds: [tenantId] }, 1);
            expect(await dump()).toMatch(/"id":"u1","name":"Alice"/);

            await run();

            expect(await dump()).not.toContain("Alice");
            await fill(otherSchema, 1);
            expect(await dump()).not.toContain("Alice");
        });
    });

    describe("concurrency", () => {
        it("waits for a running command and includes what it publishes", async () => {
            await publish("Alice");

            let commandStarted!: () => void;
            let finishCommand!: () => void;
            const started = new Promise<void>(resolve => (commandStarted = resolve));
            const finish = new Promise<void>(resolve => (finishCommand = resolve));

            const running = command(schema, tenantId, root, async scope => {
                await scope.publishEvent(renamed("Alicia"));
                commandStarted();
                await finish;
            });
            await started;

            let invalidated = false;
            const invalidation = run().then(() => (invalidated = true));
            await new Promise(resolve => setTimeout(resolve, 300));
            expect(invalidated).toBe(false);

            finishCommand();
            await Promise.all([running, invalidation]);

            expect(await dump()).not.toMatch(/Alice|Alicia/);
        });
    });

    describe("deployments", () => {
        const trackedTables = () =>
            runInTransaction(tenantDb, async db => {
                const result = await db.query(
                    "SELECT DISTINCT data_table_name FROM projection_gdpr_event ORDER BY 1;"
                );
                return result.rows.map(row => row.data_table_name as string);
            });

        it("forgets the tracked events of the tables of a rolled back deployment", async () => {
            await runInTransaction("sequential", db =>
                storeSchema(db, schema, deploymentIds[0], "")
            );
            await publish("Alice");
            await deployOther();
            await fill(otherSchema);
            expect(await trackedTables()).toContain("gdpr_users_v2");

            await rollback(deploymentIds[1]);

            expect(await trackedTables()).toEqual(["gdpr_teams", "gdpr_users"]);
        });

        it("keeps the tracking table on promote, without the events of dropped tables", async () => {
            await runInTransaction("sequential", async db => {
                await storeSchema(db, schema, deploymentIds[0], "");
                await db.query("UPDATE deployment SET promoted = true WHERE id = $1;", [
                    deploymentIds[0],
                ]);
            });
            await publish("Alice");
            await deployOther();
            await fill(otherSchema);

            // promote checks every tenant, other test files leave some behind
            await runInTransaction("sequential", db =>
                db.query(
                    "INSERT INTO projection_deployment_done (data_table_name, tenant_id) SELECT 'gdpr_users_v2', id FROM tenant ON CONFLICT DO NOTHING;"
                )
            );
            try {
                await promote(deploymentIds[1]);
            } finally {
                await runInTransaction("sequential", db =>
                    db.query(
                        "DELETE FROM projection_deployment_done WHERE data_table_name = 'gdpr_users_v2' AND tenant_id <> $1;",
                        [tenantId]
                    )
                );
            }

            expect(await trackedTables()).toEqual(["gdpr_users_v2"]);
        });
    });

    it("is available on the instance", async () => {
        const sq = newSequential(events, [users, recipients, teams], []);
        await publish("Alice");
        await sq.invalidate(tenantId, root, "gdprUsers", "u1");

        expect(await dump()).not.toContain("Alice");
    });
});
