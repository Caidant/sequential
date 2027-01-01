import type { PoolClient } from "pg";
import { hashContent } from "@/sequential/hash";
import type {
    DeploymentId,
    DeploymentSchema,
    StoredDeploymentSchema,
    StoredProjection,
} from "@/sequential/types";

export async function storeSchema(
    db: PoolClient,
    schema: DeploymentSchema,
    deploymentId: DeploymentId,
    webhookUrl: string
) {
    const currentDeploymentId = await getCurrentPromotdDeploymentId(db);

    const projections: StoredProjection[] = [];

    for (const projection of schema.projections) {
        projections.push({
            name: projection.name,
            dataTableName: projection.dataTableName,
            fields: projection.fields,
            index: projection.index,
            history: projection.history,
            upsert: projection.upsert,
            delete: projection.delete,
            gdpr: projection.gdpr,
            permissions: projection.permissions,
            logicHash: await hashContent(projection.logic.toString()),
        });
    }

    const persistedSchema: StoredDeploymentSchema = {
        events: schema.events,
        projections,
    };

    await db.query(
        /* sql */ `INSERT INTO deployment (id, parent_id, schema, webhook_url) VALUES ($1, $2, $3, $4);`,
        [deploymentId, currentDeploymentId, JSON.stringify(persistedSchema), webhookUrl]
    );
}

async function getCurrentPromotdDeploymentId(db: PoolClient) {
    const result = await db.query(/* sql */ `SELECT id FROM deployment WHERE promoted = $1;`, [
        true,
    ]);

    return result.rows.length > 0 ? (result.rows[0].id as string) : null;
}
