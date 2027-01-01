import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { migrate } from "@/sequential/db/migration";
import { runInTransaction } from "@/sequential/db/postgres";
import { getSchemaStatus } from "@/sequential/deploy/status";
import { storeSchema } from "@/sequential/persistence/schema";
import type { DeploymentSchema, Projection } from "@/sequential/types";

const tenants = ["test_status_a", "test_status_b"];
const ids = ["test-status-1", "test-status-2", "test-status-other"] as const;
const [id, secondId, otherId] = ids;

const projection = (name: string): Projection => ({
    name,
    dataTableName: name,
    fields: { title: "String", count: "Int" },
    upsert: {},
    logic: () => ({}),
});

const schema: DeploymentSchema = {
    events: [{ name: "StatusTested", payloadFields: { title: "String", id: "ID" } }],
    projections: [projection("Status_One"), projection("Status_Two")],
};
const otherSchema: DeploymentSchema = { events: [], projections: [projection("Status_Other")] };

const sql = (query: string, params: unknown[] = []) =>
    runInTransaction("sequential", db => db.query(query, params));
const store = (deploymentId: string, stored = schema) =>
    runInTransaction("sequential", db => storeSchema(db, stored, deploymentId, ""));
const promote = (deploymentId: string) =>
    sql("UPDATE deployment SET promoted = true WHERE id = $1;", [deploymentId]);
/** for all tenants, also the ones which other tests left behind */
const finish = (dataTableName: string) =>
    sql(
        "INSERT INTO projection_deployment_done (data_table_name, tenant_id) SELECT $1, id FROM tenant;",
        [dataTableName]
    );

describe("schema status", () => {
    // other tests might have left a promoted deployment behind
    let previouslyPromoted: string[] = [];

    async function cleanUp() {
        await sql("DELETE FROM deployment WHERE id = ANY($1);", [ids]);
        await sql(
            "DELETE FROM projection_deployment_done WHERE data_table_name LIKE 'Status\\_%';"
        );
    }

    beforeAll(async () => {
        await migrate();
        const result = await sql(
            "UPDATE deployment SET promoted = false WHERE promoted RETURNING id;"
        );
        previouslyPromoted = result.rows.map(row => row.id as string);
        await sql("INSERT INTO tenant (id) SELECT unnest($1::text[]) ON CONFLICT DO NOTHING;", [
            tenants,
        ]);
    });

    beforeEach(async () => {
        vi.stubEnv("VERCEL_DEPLOYMENT_ID", id);
        await cleanUp();
    });

    afterAll(async () => {
        vi.unstubAllEnvs();
        await cleanUp();
        await sql("DELETE FROM tenant WHERE id = ANY($1);", [tenants]);
        await sql("UPDATE deployment SET promoted = true WHERE id = ANY($1);", [
            previouslyPromoted,
        ]);
    });

    it("is not started without a deployment with this id", async () => {
        // even if the same schema is deployed and promoted
        await store(otherId);
        await promote(otherId);

        expect(await getSchemaStatus()).toEqual({ status: "notStarted", deploymentId: null });
    });

    it("is running until every table is filled", async () => {
        await store(id);
        expect(await getSchemaStatus()).toEqual({ status: "running", deploymentId: id });

        await finish("Status_One");
        expect(await getSchemaStatus()).toEqual({ status: "running", deploymentId: id });
    });

    it("is running until the tables of every tenant are filled", async () => {
        await store(id);
        await finish("Status_One");
        await finish("Status_Two");
        await sql("DELETE FROM projection_deployment_done WHERE tenant_id = $1;", [tenants[1]]);

        expect(await getSchemaStatus()).toEqual({ status: "running", deploymentId: id });
    });

    it("is ready once everything is filled, and promoted after the promotion", async () => {
        await store(id);
        await finish("Status_One");
        await finish("Status_Two");
        expect(await getSchemaStatus()).toEqual({ status: "ready", deploymentId: id });

        await promote(id);
        expect(await getSchemaStatus()).toEqual({ status: "promoted", deploymentId: id });
    });

    it("is superseded once another deployment was promoted in its place", async () => {
        await store(id);
        await sql("UPDATE deployment SET superseded = true WHERE id = $1;", [id]);

        expect(await getSchemaStatus()).toEqual({ status: "superseded", deploymentId: id });
    });

    it("is failed if the deployment has missed an event", async () => {
        await store(id);
        await sql("UPDATE deployment SET failed = true WHERE id = $1;", [id]);

        expect(await getSchemaStatus()).toEqual({ status: "failed", deploymentId: id });
    });

    it("is outdated if another deployment was promoted meanwhile", async () => {
        await store(id);
        await store(otherId, otherSchema);
        await promote(otherId);

        expect(await getSchemaStatus()).toEqual({ status: "outdated", deploymentId: id });
    });

    it("reports the deployment with its own id, not another one of the same schema", async () => {
        await store(id);
        await store(secondId);
        await sql("UPDATE deployment SET failed = true WHERE id = $1;", [secondId]);
        expect(await getSchemaStatus()).toEqual({ status: "running", deploymentId: id });

        vi.stubEnv("VERCEL_DEPLOYMENT_ID", secondId);
        expect(await getSchemaStatus()).toEqual({ status: "failed", deploymentId: secondId });
    });

    it.each([undefined, ""])("fails if the id is %j", async value => {
        vi.stubEnv("VERCEL_DEPLOYMENT_ID", value);

        await expect(getSchemaStatus()).rejects.toThrow("the config `deployments.id` is required");
    });
});
