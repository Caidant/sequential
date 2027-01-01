import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { projectionDataById } from "@/sequential/data";
import { migrate } from "@/sequential/db/migration";
import { runInTransaction } from "@/sequential/db/postgres";
import { publishEvent } from "@/sequential/events/publish";
import { ensureTenant } from "@/sequential/events/tenant";
import type { DeploymentSchema } from "@/sequential/types";
import { applyEventsBatch, type ApplyEventsCursor } from "./applyEvents";
import { createDataTables } from "./dataTables";

const root = { superuser: true } as const;
const tenantId = "test_fill";
const tenantDb = `s_${tenantId}`;

const schema: DeploymentSchema = {
    events: [
        { name: "FillAdded", payloadFields: { listId: "ID", title: "String" } },
        { name: "FillRemoved", payloadFields: { listId: "ID" } },
    ],
    projections: [
        {
            name: "fillLists",
            dataTableName: "fill_lists",
            fields: { titles: { elementType: "String" } },
            upsert: { FillAdded: "listId" },
            delete: { FillRemoved: "listId" },
            logic: (event: any, current: any) => ({
                titles: [...(current?.titles ?? []), event.payloadFields.title],
            }),
        },
    ],
};

async function insert(name: string, listId: string, title?: string) {
    await runInTransaction(tenantDb, db =>
        db.query("INSERT INTO event (name, payload) VALUES ($1, $2);", [
            name,
            JSON.stringify({ listId, title }),
        ])
    );
}

async function fill(batchSize: number) {
    let cursor: ApplyEventsCursor | null | undefined;

    do {
        cursor = await applyEventsBatch(schema, cursor ?? { tenantIds: [tenantId] }, batchSize);
    } while (cursor);
}

const read = async (id: string) =>
    (await projectionDataById(schema, tenantId, root, "fillLists", id)) as {
        titles: string[];
    } | null;

const cleanUp = () =>
    runInTransaction("sequential", async db => {
        await db.query("DELETE FROM projection_deployment_done WHERE tenant_id = $1;", [tenantId]);
        await db.query("DELETE FROM tenant WHERE id = $1;", [tenantId]);
    });

describe("applyEventsBatch", () => {
    beforeAll(async () => {
        await migrate();
        await cleanUp();
        await ensureTenant(tenantId);
    });

    beforeEach(async () => {
        await cleanUp();
        await runInTransaction(tenantDb, db =>
            db.query("DROP TABLE IF EXISTS fill_lists, event, projection_progress;")
        );
        await runInTransaction("sequential", async db => {
            await db.query("INSERT INTO tenant (id) VALUES ($1);", [tenantId]);
            await createDataTables(db, schema);
        });
    });

    afterAll(cleanUp);

    it("applies all events in order over several batches", async () => {
        for (const title of ["a", "b", "c"]) {
            await insert("FillAdded", "kept", title);
            await insert("FillAdded", "removed", title);
            await insert("FillAdded", "recreated", title);
        }
        await insert("FillRemoved", "removed");
        await insert("FillRemoved", "recreated");
        await insert("FillAdded", "recreated", "new");

        await fill(2);

        expect((await read("kept"))?.titles).toEqual(["a", "b", "c"]);
        expect(await read("removed")).toBeNull();
        expect((await read("recreated"))?.titles).toEqual(["new"]);
    });

    it("misses no event which is published while the table is filled", async () => {
        const titles = Array.from({ length: 30 }, (_, i) => `t${i}`);
        const publish = (title: string) =>
            publishEvent(schema, tenantId, root, {
                name: "FillAdded",
                payloadFields: { listId: "busy", title },
            });

        for (const title of titles.slice(0, 10)) {
            await publish(title);
        }

        await Promise.all([fill(3), ...titles.slice(10).map(publish)]);

        expect((await read("busy"))?.titles.sort()).toEqual(titles.sort());
    });
});
