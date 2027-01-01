import { beforeAll, describe, expect, it } from "vitest";
import { migrate } from "@/sequential/db/migration";
import { createDatabase, runInTransaction } from "@/sequential/db/postgres";
import type { DeploymentSchema } from "@/sequential/types";
import { createDataTables } from "./dataTables";

const tenantId = "test_datatables";

const schema: DeploymentSchema = {
    events: [],
    projections: [
        {
            name: "items",
            dataTableName: "items",
            fields: { title: "String", note: "String|Null" },
            index: ["title"],
            upsert: {},
            logic: () => ({}),
        },
    ],
};

describe("createDataTables", () => {
    beforeAll(async () => {
        await migrate();
        await createDatabase(`s_${tenantId}`);
        await runInTransaction(`s_${tenantId}`, db => db.query("DROP TABLE IF EXISTS items;"));
    });

    it("creates the data table and its index for a tenant", async () => {
        // the tenant is removed in the same transaction, so other tests never see it
        await runInTransaction("sequential", async db => {
            await db.query("INSERT INTO tenant (id) VALUES ($1);", [tenantId]);
            await createDataTables(db, schema);
            await db.query("DELETE FROM tenant WHERE id = $1;", [tenantId]);
        });

        const { columns, indexes } = await runInTransaction(`s_${tenantId}`, async db => ({
            columns: await db.query(
                "SELECT column_name, is_nullable FROM information_schema.columns WHERE table_name = 'items' ORDER BY ordinal_position;"
            ),
            indexes: await db.query("SELECT indexname FROM pg_indexes WHERE tablename = 'items';"),
        }));

        expect(columns.rows).toEqual([
            { column_name: "id", is_nullable: "NO" },
            { column_name: "title", is_nullable: "NO" },
            { column_name: "note", is_nullable: "YES" },
            { column_name: "last_serial", is_nullable: "NO" },
        ]);
        expect(indexes.rows.map(row => row.indexname)).toContain("items_title_idx");
    });
});
