import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { applyProjections } from "@/sequential/applyProjections";
import { projectionDataById } from "@/sequential/data";
import { migrate } from "@/sequential/db/migration";
import { createDatabase, runInTransaction } from "@/sequential/db/postgres";
import { createDataTables } from "@/sequential/deploy/dataTables";
import type { DeploymentSchema } from "@/sequential/types";

const root = { superuser: true } as const;
const tenantId = "test_apply";
const tenantDb = `s_${tenantId}`;

const schema: DeploymentSchema = {
    events: [
        {
            name: "ItemAdded",
            payloadFields: {
                itemId: "ID",
                label: "String",
                amount: "Int",
                price: "Float",
                active: "Boolean",
                note: "String|Null",
            },
        },
    ],
    projections: [
        {
            name: "counters",
            dataTableName: "counters",
            fields: {
                label: "String",
                total: "Int",
                price: "Float",
                active: "Boolean",
                note: "String|Null",
                history: { elementType: "String" },
                meta: { data: { last: "String" } },
            },
            upsert: { ItemAdded: "itemId" },
            logic: (event: any, current: any) => ({
                label: event.payloadFields.label,
                total: (current?.total ?? 0) + event.payloadFields.amount,
                price: event.payloadFields.price,
                active: event.payloadFields.active,
                note: event.payloadFields.note,
                history: [...(current?.history ?? []), event.payloadFields.label],
                meta: { last: event.payloadFields.label },
            }),
        },
    ],
};

const itemAdded = (serial: number, label: string, amount: number) => ({
    name: "ItemAdded",
    serial,
    payloadFields: { itemId: "c1", label, amount, price: 2.5, active: true, note: null },
});

// events are applied from the log, so they have to be written there first
async function apply(event: ReturnType<typeof itemAdded>) {
    await runInTransaction(tenantDb, async db => {
        await db.query("INSERT INTO event (serial, name, payload) VALUES ($1, $2, $3);", [
            event.serial,
            event.name,
            JSON.stringify(event.payloadFields),
        ]);
        await applyProjections(db, schema, event);
    });
}

const readCounter = () => projectionDataById(schema, tenantId, root, "counters", "c1");

describe("applyProjections", () => {
    beforeAll(async () => {
        await migrate();
        await createDatabase(tenantDb);
        await runInTransaction(tenantDb, db => db.query("DROP TABLE IF EXISTS counters, event;"));
        // the tenant is removed in the same transaction, so other tests never see it
        await runInTransaction("sequential", async db => {
            await db.query("INSERT INTO tenant (id) VALUES ($1);", [tenantId]);
            await createDataTables(db, schema);
            await db.query("DELETE FROM tenant WHERE id = $1;", [tenantId]);
        });
    });

    beforeEach(async () => {
        await runInTransaction(tenantDb, db =>
            db.query("DELETE FROM counters; DELETE FROM event;")
        );
    });

    it("creates and updates a row from events", async () => {
        await apply(itemAdded(1, "a", 2));
        await apply(itemAdded(2, "b", 3));

        expect(await readCounter()).toEqual({
            id: "c1",
            label: "b",
            total: 5,
            price: 2.5,
            active: true,
            note: null,
            history: ["a", "b"],
            meta: { last: "b" },
        });
    });

    it("skips an event whose data does not match the event schema", async () => {
        const event = itemAdded(1, "a", 2);

        await apply({
            ...event,
            payloadFields: { ...event.payloadFields, amount: "2" as unknown as number },
        });

        expect(await readCounter()).toBeNull();
    });
});
