import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { migrate } from "@/sequential/db/migration";
import { createDatabase, runInTransaction } from "@/sequential/db/postgres";
import { createDataTables } from "@/sequential/deploy/dataTables";
import { getSchemaStatus } from "@/sequential/deploy/status";
import { deploy, promote, rollback } from "@/sequential/deploySchema";
import { publishEvent } from "@/sequential/events/publish";
import { ensureTenant } from "@/sequential/events/tenant";
import { storeSchema } from "@/sequential/persistence/schema";
import type { DeploymentSchema, Projection } from "@/sequential/types";
import { validateSchema } from "@/sequential/validate/schema";

const tenantId = "test_promote";
const tenantDb = `s_${tenantId}`;
const ids = ["test-promote-first", "test-promote-second", "test-promote-pending"] as const;
const [first, second, pending] = ids;

const schemaWith = (...names: string[]): DeploymentSchema => ({
    events: [],
    projections: names.map((name): Projection => ({
        name,
        dataTableName: name,
        fields: { title: "String" },
        upsert: {},
        logic: () => ({}),
    })),
});

const sql = (query: string, params: unknown[] = []) =>
    runInTransaction("sequential", db => db.query(query, params));

/** stores a deployment whose tables are filled already */
async function store(id: string, schema: DeploymentSchema) {
    await runInTransaction("sequential", async db => {
        await createDataTables(db, schema);
        await storeSchema(db, schema, id, "");
        for (const { dataTableName } of schema.projections) {
            await db.query(
                "INSERT INTO projection_deployment_done (data_table_name, tenant_id) SELECT $1, id FROM tenant ON CONFLICT DO NOTHING;",
                [dataTableName]
            );
        }
    });
}

async function tables() {
    return await runInTransaction(tenantDb, async db => {
        const result = await db.query(
            "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name LIKE 'promote_%' ORDER BY table_name;"
        );
        return result.rows.map(row => row.table_name as string);
    });
}

async function cleanUp() {
    await sql("DELETE FROM deployment WHERE id = ANY($1);", [ids]);
    await sql("DELETE FROM projection_deployment_done WHERE data_table_name ILIKE 'promote\\_%';");
    await runInTransaction(tenantDb, db =>
        db.query("DROP TABLE IF EXISTS promote_first, promote_second, promote_pending;")
    );
}

describe("promote", () => {
    // other tests might have left a promoted deployment behind
    let previouslyPromoted: string[] = [];

    beforeAll(async () => {
        await migrate();
        await createDatabase(tenantDb);
        const result = await sql(
            "UPDATE deployment SET promoted = false WHERE promoted RETURNING id;"
        );
        previouslyPromoted = result.rows.map(row => row.id as string);
        await sql("INSERT INTO tenant (id) VALUES ($1) ON CONFLICT DO NOTHING;", [tenantId]);
    });

    beforeEach(cleanUp);

    afterAll(async () => {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
        await cleanUp();
        await sql("DELETE FROM tenant WHERE id = $1;", [tenantId]);
        await sql("UPDATE deployment SET promoted = true WHERE id = ANY($1);", [
            previouslyPromoted,
        ]);
    });

    it("keeps the tables of other pending deployments, whatever the case of their name", async () => {
        await store(first, schemaWith("Promote_First"));
        await store(pending, schemaWith("Promote_Pending"));

        await promote(first);

        expect(await tables()).toEqual(["promote_first", "promote_pending"]);
    });

    describe("a superseded deployment", () => {
        const superseded = /was superseded by a newer promoted deployment/;

        afterEach(() => {
            vi.unstubAllEnvs();
            vi.unstubAllGlobals();
        });

        beforeEach(async () => {
            await store(first, schemaWith("Promote_First"));
            await promote(first);
            await store(second, schemaWith("Promote_Second"));
            await promote(second);
        });

        it("is kept and reports itself as superseded", async () => {
            vi.stubEnv("VERCEL_DEPLOYMENT_ID", first);
            expect(await getSchemaStatus()).toEqual({ status: "superseded", deploymentId: first });

            vi.stubEnv("VERCEL_DEPLOYMENT_ID", second);
            expect(await getSchemaStatus()).toEqual({ status: "promoted", deploymentId: second });
        });

        it("cannot be deployed again, and nothing is created", async () => {
            vi.stubEnv("VERCEL_DEPLOYMENT_ID", first);

            await expect(deploy(schemaWith("Promote_Pending"), "", async () => {})).rejects.toThrow(
                superseded
            );
            expect(await tables()).toEqual(["promote_second"]);
        });

        it("cannot be promoted or rolled back", async () => {
            await expect(promote(first)).rejects.toThrow(superseded);
            await expect(rollback(first)).rejects.toThrow(superseded);

            const rows = await sql("SELECT id FROM deployment WHERE id = ANY($1) AND promoted;", [
                ids,
            ]);
            expect(rows.rows).toEqual([{ id: second }]);
        });

        it("does not keep its tables alive on a promotion", async () => {
            await runInTransaction(tenantDb, db => db.query("CREATE TABLE promote_first ();"));
            await store(pending, schemaWith("Promote_Second"));
            await promote(pending);

            expect(await tables()).toEqual(["promote_second"]);
        });

        it("does not keep its tables alive on a rollback", async () => {
            await store(pending, schemaWith("Promote_First"));
            await rollback(pending);

            expect(await tables()).toEqual(["promote_second"]);
        });

        it.each([false, true])(
            "is not validated against, also if it has failed: %j",
            async failed => {
                await sql("UPDATE deployment SET failed = $2 WHERE id = $1;", [first, failed]);
                // same table with other fields, which is rejected for a deployment that is alive
                const changed = schemaWith("Promote_First");
                changed.projections[0]!.fields = { other: "Int" };

                await expect(
                    runInTransaction("sequential", db => validateSchema(db, changed))
                ).resolves.toBeUndefined();
            }
        );

        it("gets no tables for new tenants", async () => {
            const newTenantId = "test_promote_new";
            const forget = async () => {
                await sql("DELETE FROM projection_deployment_done WHERE tenant_id = $1;", [
                    newTenantId,
                ]);
                await sql("DELETE FROM tenant WHERE id = $1;", [newTenantId]);
            };
            await forget();
            await createDatabase(`s_${newTenantId}`);
            await runInTransaction(`s_${newTenantId}`, db =>
                db.query("DROP TABLE IF EXISTS promote_first, promote_second;")
            );

            try {
                await ensureTenant(newTenantId);

                const result = await runInTransaction(`s_${newTenantId}`, db =>
                    db.query(
                        "SELECT table_name FROM information_schema.tables WHERE table_name IN ('promote_first', 'promote_second');"
                    )
                );
                expect(result.rows).toEqual([{ table_name: "promote_second" }]);
            } finally {
                await forget();
            }
        });

        it("receives no events", async () => {
            const event = { name: "PromoteTested", payloadFields: { id: "ID" as const } };
            const receiving = schemaWith("Promote_Second");
            receiving.projections[0]!.upsert = { PromoteTested: "id" };
            await sql(
                "UPDATE deployment SET schema = $2, webhook_url = 'http://webhook.test' WHERE id = $1;",
                [first, JSON.stringify({ events: [event], projections: receiving.projections })]
            );
            const fetchMock = vi.fn(async () => Response.json({ appliedDataTableNames: [] }));
            vi.stubGlobal("fetch", fetchMock);
            vi.stubEnv("SEQUENTIAL_WEBHOOK_SECRET", "webhook-secret-which-is-long-enough");
            // the other deployments of the test database are not of interest
            const calls = () =>
                (fetchMock.mock.calls as unknown as [string][]).filter(
                    ([url]) => url === "http://webhook.test"
                );
            const publish = () =>
                publishEvent({ events: [event], projections: [] }, tenantId, { superuser: true }, {
                    name: "PromoteTested",
                    payloadFields: { id: "1" },
                } as never);

            await publish();
            expect(calls()).toHaveLength(0);

            // the same deployment would get the event if it was alive
            await sql("UPDATE deployment SET superseded = false WHERE id = $1;", [first]);
            await publish();
            expect(calls()).toHaveLength(1);
        });
    });
});
