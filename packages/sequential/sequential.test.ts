import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { projectionDataById } from "./sequential/data";
import { migrate } from "./sequential/db/migration";
import { createDatabase, runInTransaction } from "./sequential/db/postgres";
import { schema, sq } from "./test/app/sequential";
import { applyEvents } from "./test/app/workflows/applyEvents";

const root = { superuser: true } as const;
const tenantId = "test_e2e";
const tenantDb = `s_${tenantId}`;
let deploymentId: string | undefined;

async function cleanUp() {
    await runInTransaction("sequential", async db => {
        await db.query("DELETE FROM deployment WHERE id = $1;", [deploymentId]);
        await db.query("DELETE FROM projection_deployment_done WHERE tenant_id = $1;", [tenantId]);
        await db.query("DELETE FROM tenant WHERE id = $1;", [tenantId]);
    });
}

async function publish(...titles: string[]) {
    for (const title of titles) {
        await sq.publishEvent(tenantId, root, {
            name: "E2eItemAdded",
            payloadFields: { listId: "l1", title },
        });
    }
}

const readList = () => projectionDataById(schema, tenantId, root, "e2eLists", "l1");

describe("sequential", () => {
    beforeAll(async () => {
        await migrate();
        await createDatabase(tenantDb);
        await cleanUp();
        await runInTransaction(tenantDb, db =>
            db.query("DROP TABLE IF EXISTS e2e_lists, event, projection_progress;")
        );
        await runInTransaction("sequential", db =>
            db.query("INSERT INTO tenant (id) VALUES ($1);", [tenantId])
        );
    });

    afterAll(cleanUp);

    it("deploys, applies the events in the workflow and promotes", async () => {
        // the first deployment creates the tables, so that there is something to publish to
        deploymentId = await sq.schema.deploy("", applyEvents);
        expect(deploymentId).toBe(process.env.VERCEL_DEPLOYMENT_ID);

        await vi.waitFor(() => sq.schema.promote(deploymentId!), { timeout: 30_000 });
        await publish("a", "b");

        expect(await readList()).toEqual({ id: "l1", itemCount: 2, titles: ["a", "b"] });
    });

    it("reads published data", async () => {
        const list = { id: "l1", itemCount: 2, titles: ["a", "b"] };

        expect(await sq.getById(tenantId, root, "e2eLists", "l1")).toEqual(list);
        expect((await sq.getPaginated(tenantId, root, "e2eLists")).data).toEqual([list]);
        expect(await sq.getAll(tenantId, root, "e2eLists")).toEqual([list]);
        expect(
            await sq.command(tenantId, root, async ({ getById, getPaginated, getAll }) => [
                await getById("e2eLists", "l1"),
                (await getPaginated("e2eLists")).data,
                await getAll("e2eLists"),
            ])
        ).toEqual([list, [list], [list]]);
    });

    it("fills an empty table again in the workflow", async () => {
        const before = await readList();
        await runInTransaction(tenantDb, db =>
            db.query("DELETE FROM e2e_lists; DELETE FROM projection_progress;")
        );
        await runInTransaction("sequential", db =>
            db.query("DELETE FROM projection_deployment_done WHERE tenant_id = $1;", [tenantId])
        );

        await applyInWorkflow();

        expect(await readList()).toEqual(before);
    });
});

async function applyInWorkflow() {
    const { start } = await import("workflow/api");
    const run = await start(applyEvents);
    await run.returnValue;
}
