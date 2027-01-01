import type { PoolClient } from "pg";
import { start } from "workflow/api";
import { ARCHIVE_TABLE_NAMES } from "./archive/tables";
import { assertValidSecrets, deploymentMaxAgeSeconds } from "./config";
import { migrate } from "./db/migration";
import { lock, runInTransaction } from "./db/postgres";
import { createDataTables } from "./deploy/dataTables";
import { getDeploymentId } from "./deploy/id";
import { FILE_TABLE_NAMES } from "./files/tables";
import { TRACKING_TABLE_NAME } from "./gdpr/tracking";
import { HISTORY_ARCHIVE_TABLE_NAME, HISTORY_TABLE_NAME } from "./history/history";
import { storeSchema } from "./persistence/schema";
import type { DeploymentId, DeploymentSchema } from "./types";
import { ensureQueriesRun } from "./validate/queryStatements";
import { validateSchema } from "./validate/schema";

export async function deploy(
    schema: DeploymentSchema,
    webhookUrl: string,
    applyEvents: () => Promise<void>
) {
    const deploymentId = getDeploymentId();
    // else its webhook would fail with the first event, which marks the deployment as failed
    assertValidSecrets();

    await migrate();

    await runInTransaction(`sequential`, async db => {
        await lock(db, "schema");

        await ensureNotSuperseded(db, deploymentId);
        await validateSchema(db, schema);
        // on its own connection and only with temporary tables, before anything is created
        await ensureQueriesRun(schema);
        await createDataTables(db, schema);
        await storeSchema(db, schema, deploymentId, webhookUrl);
    });

    // no arguments: the schema contains functions, the workflow imports it on its own
    await start(applyEvents);

    return deploymentId;
}

async function ensureNotSuperseded(db: PoolClient, id: DeploymentId) {
    const result = await db.query(
        /* sql */ `SELECT id FROM deployment WHERE id = $1 AND superseded;`,
        [id]
    );

    if (result.rows.length) {
        throw new Error(
            `deployment with id '${id}' was superseded by a newer promoted deployment and cannot be changed anymore`
        );
    }
}

async function ensureNoOtherPromotion(
    db: PoolClient,
    id: DeploymentId,
    parent: DeploymentId | null
) {
    const result = await db.query(/* sql */ `SELECT id FROM deployment WHERE promoted = $1;`, [
        true,
    ]);

    const currentPromoted = result.rows.length > 0 ? (result.rows[0].id as string) : null;

    if (parent === null) {
        if (currentPromoted) {
            throw new Error(
                `deployment with id '${id}' cannot be promoted because another deployment (${currentPromoted}) was promoted before this one - please rollback this one and redeploy to promote`
            );
        }
        return;
    }

    if (!currentPromoted) {
        throw new Error(
            `this is strange and should not happen - somehow a promoted deployment disappeared`
        );
    }

    if (currentPromoted !== parent) {
        throw new Error(
            `deployment with id '${id}' cannot be promoted because another deployment (${currentPromoted}) was promoted before this one - please rollback this one and redeploy to promote`
        );
    }
}

export async function promote(deploymentId: DeploymentId) {
    await runInTransaction("sequential", async db => {
        await lock(db, "schema");
        await ensureNotSuperseded(db, deploymentId);

        const result = await db.query(
            /* sql */ `SELECT id, schema, promoted, parent_id, failed FROM deployment WHERE id = $1;`,
            [deploymentId]
        );

        if (result.rowCount === 0) {
            throw new Error(`No schema found for cleanup of deploymentId: ${deploymentId}`);
        }

        if (result.rows[0]!.failed) {
            throw new Error(
                `deployment with id '${deploymentId}' cannot be promoted because it has missed an event - please rollback and redeploy`
            );
        }

        await ensureNoOtherPromotion(db, deploymentId, result.rows[0]["parent_id"] as string);

        const tenantRows = await db.query(/* sql */ `SELECT id FROM tenant;`);
        const tenantIds = tenantRows.rows.map(row => row.id);
        const deploymentSchema = result.rows[0]!.schema as DeploymentSchema;
        const activeDataTableNames = new Set(
            deploymentSchema.projections.map(projection =>
                toDatabaseTableName(projection.dataTableName)
            )
        );

        const promotedSchemaResult = await db.query(
            /* sql */ `SELECT schema FROM deployment WHERE promoted = $1;`,
            [true]
        );
        const allNonPromiotedSchemaResult = await db.query(
            /* sql */ `SELECT schema FROM deployment WHERE promoted = $1 AND NOT superseded;`,
            [false]
        );
        for (const row of allNonPromiotedSchemaResult.rows) {
            const currentSchema = row.schema as DeploymentSchema;

            for (const projection of currentSchema.projections) {
                activeDataTableNames.add(toDatabaseTableName(projection.dataTableName));
            }
        }

        const oldDataTableNames = new Set<string>();

        for (const row of promotedSchemaResult.rows) {
            const oldSchema = row.schema as DeploymentSchema;

            for (const projection of oldSchema.projections) {
                const dataTableName = toDatabaseTableName(projection.dataTableName);

                if (!activeDataTableNames.has(dataTableName)) {
                    oldDataTableNames.add(dataTableName);
                }
            }
        }

        for (const tenantId of tenantIds) {
            for (const projection of deploymentSchema.projections) {
                const doneResult = await db.query(
                    /* sql */ `SELECT data_table_name FROM projection_deployment_done WHERE data_table_name = $1 AND tenant_id = $2;`,
                    [projection.dataTableName, tenantId]
                );

                if (doneResult.rowCount === 0) {
                    throw new Error(
                        `Data table ${projection.dataTableName} for tenant ${tenantId} is not done migrating. Cannot cleanup deployment ${deploymentId}.`
                    );
                }
            }

            await runInTransaction(`s_${tenantId}`, async tenantDb => {
                const tableResult = await tenantDb.query(
                    /* sql */ `
                    SELECT table_name
                    FROM information_schema.tables
                    WHERE table_schema = 'public'
                        AND table_type = 'BASE TABLE'
                        AND table_name != ALL($1::text[]);
                `,
                    [
                        [
                            "event",
                            "projection_progress",
                            TRACKING_TABLE_NAME,
                            HISTORY_TABLE_NAME,
                            HISTORY_ARCHIVE_TABLE_NAME,
                            ...ARCHIVE_TABLE_NAMES,
                            ...FILE_TABLE_NAMES,
                        ],
                    ]
                );

                for (const row of tableResult.rows) {
                    const dataTableName = row.table_name as string;
                    if (!activeDataTableNames.has(dataTableName)) {
                        oldDataTableNames.add(dataTableName);
                    }
                }

                await dropDataTables(tenantDb, oldDataTableNames);
            });
        }

        await db.query(
            /* sql */ `UPDATE deployment SET promoted = false, superseded = true WHERE promoted = true;`
        );
        await db.query(/* sql */ `UPDATE deployment SET promoted = true WHERE id = $1;`, [
            deploymentId,
        ]);

        if (oldDataTableNames.size > 0) {
            await db.query(
                /* sql */ `DELETE FROM projection_deployment_done WHERE LOWER(data_table_name) = ANY($1::text[]);`,
                [[...oldDataTableNames]]
            );
        }
    });
}

export async function rollback(deploymentId: DeploymentId) {
    await runInTransaction("sequential", async db => {
        await lock(db, "schema");
        await rollbackLocked(db, deploymentId);
    });
}

/** to be called while holding the schema lock */
async function rollbackLocked(db: PoolClient, deploymentId: DeploymentId) {
    await ensureNotSuperseded(db, deploymentId);

    const result = await db.query(
        /* sql */ `SELECT schema, promoted FROM deployment WHERE id = $1;`,
        [deploymentId]
    );

    if (result.rowCount === 0) {
        throw new Error(`No schema found for rollback of deploymentId: ${deploymentId}`);
    }

    const allOtherSchemaResult = await db.query(
        /* sql */ `SELECT schema FROM deployment WHERE id != $1 AND NOT superseded;`,
        [deploymentId]
    );
    const activeDataTableNames = new Set();

    for (const row of allOtherSchemaResult.rows) {
        const currentSchema = row.schema as DeploymentSchema;

        for (const projection of currentSchema.projections) {
            activeDataTableNames.add(toDatabaseTableName(projection.dataTableName));
        }
    }

    const oldDataTableNames = new Set<string>();

    // the tables of a promoted deployment hold the live data and are never dropped here
    for (const row of result.rows.filter(row => !row.promoted)) {
        const oldSchema = row.schema as DeploymentSchema;

        for (const projection of oldSchema.projections) {
            const dataTableName = toDatabaseTableName(projection.dataTableName);

            if (!activeDataTableNames.has(dataTableName)) {
                oldDataTableNames.add(dataTableName);
            }
        }
    }

    const tenantRows = await db.query(/* sql */ `SELECT id FROM tenant;`);
    const tenantIds = tenantRows.rows.map(row => row.id);

    for (const tenantId of tenantIds) {
        await runInTransaction(`s_${tenantId}`, async tenantDb => {
            await dropDataTables(tenantDb, oldDataTableNames);
        });
    }

    await db.query(/* sql */ `DELETE FROM deployment WHERE id = $1;`, [deploymentId]);

    // otherwise a redeployment would treat the dropped tables as already migrated
    if (oldDataTableNames.size > 0) {
        await db.query(
            /* sql */ `DELETE FROM projection_deployment_done WHERE LOWER(data_table_name) = ANY($1::text[]);`,
            [[...oldDataTableNames]]
        );
    }
}

export interface CleanupResult {
    rolledBack: DeploymentId[];
    failed: { deploymentId: DeploymentId; error: string }[];
}

/** rolls back the deployments which are older than the configured age and were never promoted */
export async function cleanup(): Promise<CleanupResult> {
    const maxAgeSeconds = deploymentMaxAgeSeconds();
    const cleaned: CleanupResult = { rolledBack: [], failed: [] };

    if (maxAgeSeconds === null) {
        return cleaned;
    }

    await migrate();

    const expired = `NOT promoted AND NOT superseded AND created_at < now() - make_interval(secs => $1)`;
    const candidates = await runInTransaction("sequential", db =>
        db.query(`SELECT id FROM deployment WHERE ${expired} ORDER BY created_at, id;`, [
            maxAgeSeconds,
        ])
    );

    // each in its own transaction, so that one which fails does not keep the others
    for (const deploymentId of candidates.rows.map(row => row.id as DeploymentId)) {
        try {
            const rolledBack = await runInTransaction("sequential", async db => {
                await lock(db, "schema");

                // it might have been promoted, rolled back or deployed again while waiting
                const still = await db.query(
                    `SELECT id FROM deployment WHERE ${expired} AND id = $2;`,
                    [maxAgeSeconds, deploymentId]
                );
                if (!still.rowCount) {
                    return false;
                }

                await rollbackLocked(db, deploymentId);
                return true;
            });

            if (rolledBack) {
                cleaned.rolledBack.push(deploymentId);
            }
        } catch (error) {
            console.error(`auto rollback of deployment ${deploymentId} failed`, error);
            cleaned.failed.push({ deploymentId, error: (error as Error).message });
        }
    }

    return cleaned;
}

async function dropDataTables(tenantDb: PoolClient, dataTableNames: Set<string>) {
    for (const dataTableName of dataTableNames) {
        await tenantDb.query(`DROP TABLE IF EXISTS ${quoteIdentifier(dataTableName)};`);
    }

    // a table which is created again has to be filled from the start
    for (const table of [
        "projection_progress",
        TRACKING_TABLE_NAME,
        HISTORY_TABLE_NAME,
        HISTORY_ARCHIVE_TABLE_NAME,
    ]) {
        const exists = await tenantDb.query(/* sql */ `SELECT to_regclass($1) AS name;`, [table]);

        if (exists.rows[0]!.name) {
            await tenantDb.query(
                `DELETE FROM ${table} WHERE LOWER(data_table_name) = ANY($1::text[]);`,
                [[...dataTableNames]]
            );
        }
    }
}

function toDatabaseTableName(value: string) {
    return value.toLowerCase();
}

function quoteIdentifier(value: string) {
    return `"${value.replace(/"/g, '""')}"`;
}
