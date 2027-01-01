import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "@/sequential/db/migration";
import { runInTransaction } from "@/sequential/db/postgres";
import { storeSchema } from "@/sequential/persistence/schema";
import type { DeploymentSchema, StoredDeploymentSchema } from "@/sequential/types";
import { hasProjectionChanged } from "@/sequential/validate/projection";

const deploymentId = "test-store-schema";

const schema: DeploymentSchema = {
    events: [],
    projections: [
        {
            name: "Notes",
            dataTableName: "notes_v1",
            fields: { title: "String" },
            upsert: {},
            history: true,
            logic: () => ({}),
        },
    ],
};

async function stored() {
    return await runInTransaction("sequential", async db => {
        const result = await db.query("SELECT schema FROM deployment WHERE id = $1;", [
            deploymentId,
        ]);

        return result.rows[0].schema as StoredDeploymentSchema;
    });
}

async function cleanUp() {
    await runInTransaction("sequential", db =>
        db.query("DELETE FROM deployment WHERE id = $1;", [deploymentId])
    );
}

describe("storeSchema", () => {
    beforeAll(async () => {
        await migrate();
        await cleanUp();
    });

    afterAll(cleanUp);

    it("keeps the history of a projection, so that deploying it again is no change", async () => {
        await runInTransaction("sequential", db => storeSchema(db, schema, deploymentId, ""));

        const [projection] = (await stored()).projections;

        expect(projection?.history).toBe(true);
        expect(
            hasProjectionChanged(projection!, {
                ...projection!,
                history: true,
                logicHash: projection!.logicHash,
            })
        ).toBe(false);
    });
});
