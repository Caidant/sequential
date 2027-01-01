import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { migrate } from "@/sequential/db/migration";
import { runInTransaction } from "@/sequential/db/postgres";
import { deploy } from "@/sequential/deploySchema";
import { publishEvent } from "@/sequential/events/publish";
import type { DeploymentSchema } from "@/sequential/types";
import { applyEvents } from "@/test/app/workflows/applyEvents";

const tenantId = "test_deployment_id";
const schema: DeploymentSchema = {
    events: [{ name: "DeploymentIdTested", payloadFields: {} }],
    projections: [],
};

const deploymentIds = () =>
    runInTransaction("sequential", async db => {
        const result = await db.query("SELECT id FROM deployment ORDER BY id;");
        return result.rows.map(row => row.id as string);
    });

describe("deployment id", () => {
    beforeAll(migrate);

    afterEach(async () => {
        vi.unstubAllEnvs();
        await runInTransaction("sequential", async db => {
            await db.query("DELETE FROM deployment WHERE id = 'dpl_from_env';");
            await db.query("DELETE FROM tenant WHERE id = $1;", [tenantId]);
        });
    });

    it("is taken from VERCEL_DEPLOYMENT_ID, also outside of Vercel", async () => {
        vi.stubEnv("VERCEL", "");
        vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_from_env");

        expect(await deploy(schema, "", applyEvents)).toBe("dpl_from_env");
        expect(await deploymentIds()).toContain("dpl_from_env");
    });

    it.each([undefined, ""])("deploying fails and stores nothing if it is %j", async value => {
        const before = await deploymentIds();
        vi.stubEnv("VERCEL_DEPLOYMENT_ID", value);

        await expect(deploy(schema, "", async () => {})).rejects.toThrow(
            "the config `deployments.id` is required"
        );
        expect(await deploymentIds()).toEqual(before);
    });

    it.each([undefined, ""])("publishing fails if it is %j", async value => {
        vi.stubEnv("VERCEL_DEPLOYMENT_ID", value);

        await expect(
            publishEvent(schema, tenantId, { superuser: true }, {
                name: "DeploymentIdTested",
                payloadFields: {},
            } as never)
        ).rejects.toThrow("the config `deployments.id` is required");
    });
});
