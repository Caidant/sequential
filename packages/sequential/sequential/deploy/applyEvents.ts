import type { PoolClient } from "pg";
import { applyEventsToTables } from "@/sequential/applyProjections";
import { readEvents, storeGdprReferences } from "@/sequential/archive/events";
import { ensureArchiveTables } from "@/sequential/archive/tables";
import {
    lockEventLogExclusive,
    lockSession,
    runInTransaction,
    runWithSession,
} from "@/sequential/db/postgres";
import { getDoneDataTableNames, getProgress } from "@/sequential/events/done";
import type { DeploymentSchema, Projection } from "@/sequential/types";

/** where the next batch continues, has to stay serializable as it is passed between workflow steps */
export interface ApplyEventsCursor {
    tenantIds: string[];
}

/**
 * Applies the next batch of events to the tables of a deployment which are not filled yet.
 * Returns the cursor to continue with, or null once all tables of all tenants are done.
 */
export async function applyEventsBatch(
    schema: DeploymentSchema,
    cursor?: ApplyEventsCursor,
    batchSize: number = 1000
): Promise<ApplyEventsCursor | null> {
    const tenantIds = cursor?.tenantIds ?? (await getTenants());
    const [tenantId, ...remainingTenantIds] = tenantIds;

    if (!tenantId) {
        return null;
    }

    if (!(await applyTenantBatch(tenantId, schema, batchSize))) {
        return { tenantIds };
    }

    return remainingTenantIds.length ? { tenantIds: remainingTenantIds } : null;
}

async function getTenants() {
    return await runInTransaction("sequential", async db => {
        const result = await db.query(/* sql */ `SELECT id FROM tenant;`);
        return result.rows.map(row => row.id as string);
    });
}

/** returns true once all tables of the tenant are done */
async function applyTenantBatch(tenantId: string, schema: DeploymentSchema, batchSize: number) {
    // without projections there are no tables, not even the event table
    if (!schema.projections.length) {
        return true;
    }

    return await runWithSession(`s_${tenantId}`, async (client, transaction) => {
        // other workflows might fill the same tables
        await lockSession(client, "apply_events");

        const done = await getDoneDataTableNames(tenantId);
        const projections = schema.projections.filter(
            projection => !done.has(projection.dataTableName)
        );

        if (!projections.length) {
            return true;
        }

        await ensureArchiveTables(client);
        const progress = await getProgress(client);
        const afterSerial = Math.min(
            ...projections.map(projection => progress[projection.dataTableName] ?? 0)
        );
        let { events, archived } = await readEvents(client, afterSerial, batchSize);
        const isLastBatch = !archived && events.length < batchSize;

        if (isLastBatch) {
            // publishing pauses until the tables are marked as done, so that no event is missed
            await lockEventLogExclusive(client);
            ({ events, archived } = await readEvents(client, afterSerial, batchSize));
        }

        const lastSerial = events.at(-1)?.serial ?? afterSerial;

        await transaction(async () => {
            await applyEventsToTables(client, schema, projections, events, progress);

            if (archived) {
                // this schema might see personal data in events which were archived without
                await storeGdprReferences(
                    client,
                    schema.events,
                    events.map(({ serial, name, payloadFields }) => ({
                        serial,
                        name,
                        payload: payloadFields,
                    }))
                );
            }
            await storeProgress(client, projections, lastSerial);
        });

        if (!isLastBatch || archived || events.length === batchSize) {
            return false;
        }

        await storeTablesAsDone(tenantId, projections);
        return true;
    });
}

async function storeProgress(client: PoolClient, projections: Projection[], serial: number) {
    for (const projection of projections) {
        await client.query(
            /* sql */ `INSERT INTO projection_progress (data_table_name, serial) VALUES ($1, $2)
                ON CONFLICT (data_table_name) DO UPDATE SET serial = GREATEST(projection_progress.serial, excluded.serial);`,
            [projection.dataTableName, serial]
        );
    }
}

async function storeTablesAsDone(tenantId: string, projections: Projection[]) {
    await runInTransaction("sequential", async db => {
        for (const projection of projections) {
            await db.query(
                /* sql */ `INSERT INTO projection_deployment_done (data_table_name, tenant_id) VALUES ($1, $2) ON CONFLICT (tenant_id, data_table_name) DO NOTHING;`,
                [projection.dataTableName, tenantId]
            );
        }
    });
}
