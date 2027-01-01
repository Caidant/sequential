import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "@/sequential/db/migration";
import { createDatabase, runInTransaction } from "@/sequential/db/postgres";
import { createDataTables } from "@/sequential/deploy/dataTables";
import { rollback } from "@/sequential/deploySchema";
import { storeSchema } from "@/sequential/persistence/schema";
import type { DeploymentSchema, Projection } from "@/sequential/types";

const tenantId = "test_rollback";
const tenantDb = `s_${tenantId}`;

const projection = (name: string): Projection => ({
    name,
    dataTableName: name,
    fields: { title: "String" },
    upsert: {},
    logic: () => ({}),
});

const promoted: DeploymentSchema = { events: [], projections: [projection("Shared_Items")] };
const candidate: DeploymentSchema = {
    events: [],
    projections: [projection("Shared_Items"), projection("New_Items")],
};

const deploymentIds = ["test-rollback-promoted", "test-rollback-candidate"] as const;

async function tables() {
    return await runInTransaction(tenantDb, async db => {
        const result = await db.query(
            "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name;"
        );
        return result.rows.map(row => row.table_name as string);
    });
}

async function doneTables() {
    return await runInTransaction("sequential", async db => {
        const result = await db.query(
            "SELECT data_table_name FROM projection_deployment_done WHERE tenant_id = $1 ORDER BY data_table_name;",
            [tenantId]
        );
        return result.rows.map(row => row.data_table_name as string);
    });
}

async function cleanUp() {
    await runInTransaction("sequential", async db => {
        await db.query("DELETE FROM deployment WHERE id = ANY($1);", [deploymentIds]);
        await db.query("DELETE FROM projection_deployment_done WHERE tenant_id = $1;", [tenantId]);
        await db.query("DELETE FROM tenant WHERE id = $1;", [tenantId]);
    });
}

describe("rollback", () => {
    beforeAll(async () => {
        await migrate();
        await createDatabase(tenantDb);
        await cleanUp();
        await runInTransaction(tenantDb, db =>
            db.query("DROP TABLE IF EXISTS Shared_Items, New_Items, projection_progress;")
        );
        await runInTransaction("sequential", async db => {
            await db.query("INSERT INTO tenant (id) VALUES ($1);", [tenantId]);
            await createDataTables(db, candidate);
            await storeSchema(db, promoted, deploymentIds[0], "");
            await db.query("UPDATE deployment SET promoted = true WHERE id = $1;", [
                deploymentIds[0],
            ]);
            await storeSchema(db, candidate, deploymentIds[1], "");
            await db.query(
                "INSERT INTO projection_deployment_done (data_table_name, tenant_id) VALUES ('Shared_Items', $1), ('New_Items', $1);",
                [tenantId]
            );
        });
    });

    afterAll(cleanUp);

    it("drops only the tables that no other deployment uses", async () => {
        await rollback(deploymentIds[1]);

        expect(await tables()).toEqual([
            "event",
            "event_archive",
            "event_archive_gdpr",
            "event_archive_rewrite",
            "projection_gdpr_event",
            "projection_progress",
            "projection_row_archive",
            "projection_row_event",
            "shared_items",
        ]);
        expect(await doneTables()).toEqual(["Shared_Items"]);
    });

    it("forgets the progress of dropped tables, so that they are filled again", async () => {
        await runInTransaction(tenantDb, db =>
            db.query(
                "INSERT INTO projection_progress (data_table_name, serial) VALUES ('Shared_Items', 5), ('New_Items', 5);"
            )
        );
        await runInTransaction("sequential", db =>
            storeSchema(db, candidate, deploymentIds[1], "")
        );
        await runInTransaction(tenantDb, db => db.query("CREATE TABLE New_Items (id TEXT);"));

        await rollback(deploymentIds[1]);

        const progress = await runInTransaction(tenantDb, async db => {
            const result = await db.query("SELECT data_table_name FROM projection_progress;");
            return result.rows.map(row => row.data_table_name as string);
        });
        expect(progress).toEqual(["Shared_Items"]);
    });

    it("keeps the data of a promoted deployment", async () => {
        await rollback(deploymentIds[0]);

        expect(await tables()).toEqual([
            "event",
            "event_archive",
            "event_archive_gdpr",
            "event_archive_rewrite",
            "projection_gdpr_event",
            "projection_progress",
            "projection_row_archive",
            "projection_row_event",
            "shared_items",
        ]);
    });
});
