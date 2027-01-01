import { migrate } from "@/sequential/db/migration";
import { runInTransaction } from "@/sequential/db/postgres";
import type { DeploymentId } from "@/sequential/types";
import { getDeploymentId } from "./id";

export type SchemaStatus =
    | { status: "notStarted"; deploymentId: null }
    | {
          status: "running" | "ready" | "promoted" | "superseded" | "failed" | "outdated";
          deploymentId: DeploymentId;
      };

/** the status of the deployment this code runs in */
export async function getSchemaStatus(): Promise<SchemaStatus> {
    const deploymentId = getDeploymentId();

    await migrate();

    // one statement, so that a promotion or rollback in between cannot mix two states
    const result = await runInTransaction("sequential", db =>
        db.query(
            /* sql */ `
            SELECT
                d.promoted,
                d.failed,
                d.superseded,
                d.parent_id IS NOT DISTINCT FROM (SELECT id FROM deployment WHERE promoted) AS promotable,
                NOT EXISTS (
                    SELECT FROM tenant t, jsonb_array_elements(d.schema -> 'projections') p
                    WHERE NOT EXISTS (
                        SELECT FROM projection_deployment_done done
                        WHERE done.tenant_id = t.id AND done.data_table_name = p ->> 'dataTableName'
                    )
                ) AS done
            FROM deployment d
            WHERE d.id = $1;`,
            [deploymentId]
        )
    );

    const row = result.rows[0];
    if (!row) {
        return { status: "notStarted", deploymentId: null };
    }

    if (row.promoted) {
        return { status: "promoted", deploymentId };
    }
    if (row.superseded) {
        return { status: "superseded", deploymentId };
    }
    if (row.failed) {
        return { status: "failed", deploymentId };
    }
    if (!row.promotable) {
        return { status: "outdated", deploymentId };
    }
    return { status: row.done ? "ready" : "running", deploymentId };
}
