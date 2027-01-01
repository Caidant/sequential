import type { PoolClient } from "pg";
import { runInTransaction } from "@/sequential/db/postgres";

/** the tables of a tenant which the deployment workflow has filled */
export async function getDoneDataTableNames(tenantId: string) {
    return await runInTransaction(
        "sequential",
        async db => {
            const result = await db.query(
                /* sql */ `SELECT data_table_name FROM projection_deployment_done WHERE tenant_id = $1;`,
                [tenantId]
            );
            return new Set(result.rows.map(row => row.data_table_name as string));
        },
        "lockHolder"
    );
}

/** per table the serial up to which the deployment workflow has applied all events */
export async function getProgress(tenantDb: PoolClient): Promise<Record<string, number>> {
    const result = await tenantDb.query(
        /* sql */ `SELECT data_table_name, serial FROM projection_progress;`
    );

    return Object.fromEntries(
        result.rows.map(row => [row.data_table_name as string, Number(row.serial)])
    );
}
