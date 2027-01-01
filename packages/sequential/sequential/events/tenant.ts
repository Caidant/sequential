import { assertValidTenantId, isValidTenantId } from "@/sequential/db/name";
import { createDatabase, lock, runInTransaction } from "@/sequential/db/postgres";
import { createDataTableForProjection, createEventsTable } from "@/sequential/deploy/dataTables";
import type { StoredDeploymentSchema } from "@/sequential/types";

/** creates the database of a new tenant with the tables of all deployments */
export async function ensureTenant(tenantId: string) {
    assertValidTenantId(tenantId);

    if (await tenantExists(tenantId)) {
        return;
    }

    await runInTransaction("sequential", async db => {
        // no deployment may change while the tables are created
        await lock(db, "schema");

        const existing = await db.query(/* sql */ `SELECT id FROM tenant WHERE id = $1;`, [
            tenantId,
        ]);
        if (existing.rowCount) {
            return;
        }

        const deployments = await db.query(
            /* sql */ `SELECT schema FROM deployment WHERE NOT superseded;`
        );
        const projections = deployments.rows.flatMap(
            row => (row.schema as StoredDeploymentSchema).projections
        );

        await createDatabase(`s_${tenantId}`);
        await runInTransaction(`s_${tenantId}`, async tenantDb => {
            await createEventsTable(tenantDb);

            for (const projection of projections) {
                await createDataTableForProjection(projection, tenantDb);
            }
        });

        // there are no events yet, so there is nothing left to apply
        for (const projection of projections) {
            await db.query(
                /* sql */ `INSERT INTO projection_deployment_done (data_table_name, tenant_id) VALUES ($1, $2) ON CONFLICT (tenant_id, data_table_name) DO NOTHING;`,
                [projection.dataTableName, tenantId]
            );
        }

        await db.query(/* sql */ `INSERT INTO tenant (id) VALUES ($1);`, [tenantId]);
    });
}

/** false also for ids which no tenant can have */
export async function tenantExists(tenantId: string) {
    if (!isValidTenantId(tenantId)) {
        return false;
    }

    return await runInTransaction("sequential", async db => {
        const result = await db.query(/* sql */ `SELECT id FROM tenant WHERE id = $1;`, [tenantId]);
        return !!result.rowCount;
    });
}
