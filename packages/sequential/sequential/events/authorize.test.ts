import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Caller } from "@/schema/types/permission";
import { projectionDataById } from "@/sequential/data";
import { migrate } from "@/sequential/db/migration";
import { runInTransaction } from "@/sequential/db/postgres";
import { createDataTables } from "@/sequential/deploy/dataTables";
import { PermissionError } from "@/sequential/permissions";
import type { DeploymentSchema, Projection } from "@/sequential/types";
import { command, publishEvent } from "./publish";
import { ensureTenant } from "./tenant";

const tenantId = "test-authorize";
const tenantDb = `s_${tenantId}`;

const tasks: Projection = {
    name: "auth_tasks",
    dataTableName: "auth_tasks",
    fields: { title: "String" },
    upsert: { AuthSet: "id" },
    delete: { AuthRemoved: "id" },
    logic: (event: any) => ({ title: event.payloadFields.title }),
};

const schema: DeploymentSchema = {
    events: [
        {
            name: "AuthSet",
            payloadFields: { id: "ID", title: "String" },
            permissions: { publish: ["writer", "admin"] },
        },
        { name: "AuthRemoved", payloadFields: { id: "ID" } },
    ],
    projections: [tasks],
};

const root: Caller = { superuser: true };
const as = (...scopes: string[]): Caller => ({ scopes });

const set = (title: string) => ({ name: "AuthSet", payloadFields: { id: "t1", title } });
const removed = { name: "AuthRemoved", payloadFields: { id: "t1" } };

const read = () => projectionDataById(schema, tenantId, root, "auth_tasks", "t1");

async function eventCount() {
    return await runInTransaction(tenantDb, async db => {
        const result = await db.query("SELECT COUNT(*) AS count FROM event;");
        return Number(result.rows[0].count);
    });
}

async function cleanUp() {
    await runInTransaction("sequential", async db => {
        await db.query("DELETE FROM projection_deployment_done WHERE tenant_id = $1;", [tenantId]);
        await db.query("DELETE FROM tenant WHERE id = $1;", [tenantId]);
    });
}

describe("publish permissions", () => {
    beforeAll(migrate);

    beforeEach(async () => {
        await cleanUp();
        await ensureTenant(tenantId);
        await runInTransaction(tenantDb, db =>
            db.query("DROP TABLE IF EXISTS auth_tasks, event, projection_progress;")
        );
        await runInTransaction("sequential", async db => {
            await createDataTables(db, schema);
            await db.query(
                "INSERT INTO projection_deployment_done (data_table_name, tenant_id) VALUES ($1, $2);",
                ["auth_tasks", tenantId]
            );
        });
    });

    afterAll(cleanUp);

    it("needs one of the publish scopes of the event", async () => {
        await publishEvent(schema, tenantId, as("other", "writer"), set("a"));
        await publishEvent(schema, tenantId, as("admin"), set("b"));

        for (const caller of [as(), as("other")]) {
            await expect(publishEvent(schema, tenantId, caller, set("c"))).rejects.toThrow(
                PermissionError
            );
        }

        expect(await eventCount()).toBe(2);
        expect(await read()).toMatchObject({ title: "b" });
    });

    it("lets only superusers publish events without permissions", async () => {
        await publishEvent(schema, tenantId, root, set("a"));

        await expect(publishEvent(schema, tenantId, as("writer"), removed)).rejects.toThrow(
            "not allowed to publish event 'AuthRemoved'"
        );
        expect(await read()).not.toBeNull();

        await publishEvent(schema, tenantId, root, removed);
        expect(await read()).toBeNull();
    });

    it("stores nothing of a denied event, also if the command goes on", async () => {
        await command(schema, tenantId, as("writer"), async scope => {
            await scope.publishEvent(set("a"));
            await expect(scope.publishEvent(removed)).rejects.toThrow(PermissionError);
        });

        expect(await eventCount()).toBe(1);
        expect(await read()).toMatchObject({ title: "a" });
    });

    it("stores nothing if a command fails because of a denied event", async () => {
        await expect(
            command(schema, tenantId, as("writer"), async scope => {
                await scope.publishEvent(set("a"));
                await scope.publishEvent(removed);
            })
        ).rejects.toThrow(PermissionError);

        expect(await eventCount()).toBe(0);
    });
});
