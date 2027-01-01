import { createServer, type AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { defineEvent, defineProjection, defineQuery, newSequential } from "@/index";
import { migrate } from "@/sequential/db/migration";
import { runInTransaction } from "@/sequential/db/postgres";
import { ensureTenant } from "./tenant";

const tenantId = "test-tenant-exists";
const sq = newSequential([], [], []);

const cleanUp = () =>
    runInTransaction("sequential", async db => {
        await db.query("DELETE FROM projection_deployment_done WHERE tenant_id = $1;", [tenantId]);
        await db.query("DELETE FROM tenant WHERE id = $1;", [tenantId]);
    });

describe("tenantExists", () => {
    beforeAll(async () => {
        await migrate();
        await cleanUp();
    });

    afterAll(cleanUp);

    it("is false until the tenant is created, and does not create it", async () => {
        expect(await sq.tenantExists(tenantId)).toBe(false);
        expect(await sq.tenantExists(tenantId)).toBe(false);

        await ensureTenant(tenantId);
        expect(await sq.tenantExists(tenantId)).toBe(true);
    });

    it.each(["", "a b", "a/b", "a;DROP", "a".repeat(61)])(
        "is false for the invalid id '%s'",
        async id => {
            expect(await sq.tenantExists(id)).toBe(false);
        }
    );
});

describe("an invalid tenant id", () => {
    const named = defineEvent({
        name: "TenantThingNamed",
        payloadFields: { id: "ID", name: "String" },
    });
    const things = defineProjection([named], {
        name: "tenantThings",
        dataTableName: "tenant_things",
        fields: { name: "String" },
        history: true,
        upsert: { TenantThingNamed: "id" },
        logic: event => ({ name: event.payloadFields.name }),
    });
    const thingCount = defineQuery([things], {
        name: "tenantThingCount",
        projections: ["tenantThings"],
        result: { count: "Int" },
        sql: `SELECT count(*)::int AS "count" FROM tenant_things`,
    });
    const reads = newSequential([named], [things], [thingCount]);
    const root = { superuser: true } as const;

    // the id is part of the url of the database, whose params can name another server
    it.each<[string, (id: string) => Promise<unknown>]>([
        ["getById", id => reads.getById(id, root, "tenantThings", "t1")],
        ["getAll", id => reads.getAll(id, root, "tenantThings")],
        ["getEvents", id => reads.getEvents(id, root, "tenantThings", "t1")],
        ["queryAll", id => reads.queryAll(id, root, "tenantThingCount")],
        ["queryPaginated", id => reads.queryPaginated(id, root, "tenantThingCount")],
        ["a transaction", id => runInTransaction(`s_${id}`, async () => null)],
    ])("never connects to a database: %s", async (_, read) => {
        const connected = vi.fn();
        const server = createServer(socket => {
            connected();
            socket.destroy();
        });
        await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
        const { port } = server.address() as AddressInfo;

        try {
            await expect(read(`x?host=127.0.0.1&port=${port}`)).rejects.toThrow(
                "invalid tenant id"
            );
            expect(connected).not.toHaveBeenCalled();
        } finally {
            server.close();
        }
    });
});
