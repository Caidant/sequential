import type { PoolClient } from "pg";
import type { Caller } from "@/schema/types/permission";
import { rewriteArchives } from "@/sequential/archive/rewrite";
import { ensureArchiveTables } from "@/sequential/archive/tables";
import { assertValidTenantId } from "@/sequential/db/name";
import {
    isDatabaseDoesNotExistError,
    lockEventLogExclusiveInTransaction,
    runInTransaction,
} from "@/sequential/db/postgres";
import { getDoneDataTableNames } from "@/sequential/events/done";
import { notifyProjectionChanges } from "@/sequential/events/notify";
import {
    assertCanInvalidate,
    PermissionError,
    restrictionClauses,
    restrictionsOf,
} from "@/sequential/permissions";
import type {
    DeploymentSchema,
    Event,
    Projection,
    StoredDeploymentSchema,
} from "@/sequential/types";
import {
    applyInvalidation,
    INVALIDATION_EVENT_NAME,
    TRACKING_TABLE_NAME,
    type InvalidationPayload,
} from "./tracking";

/**
 * Replaces the personal data of a row with the configured fallbacks: in the events which belong to
 * it and in all rows these events have affected. All of it happens in one transaction.
 */
export async function invalidate(
    schema: DeploymentSchema,
    tenantId: string,
    caller: Caller,
    projectionName: string,
    id: string
) {
    const projection = schema.projections.find(p => p.name === projectionName);

    if (!projection) {
        throw new Error(
            `unable to invalidate data of a projection that does not exist '${projectionName}'`
        );
    }

    assertCanInvalidate(caller, projection);
    assertValidTenantId(tenantId);

    try {
        await runInTransaction(`s_${tenantId}`, async (db, context) => {
            // rare, and nothing may copy the personal data into other rows while it is replaced
            await lockEventLogExclusiveInTransaction(db);

            if (!(await getDoneDataTableNames(tenantId)).has(projection.dataTableName)) {
                throw new Error(
                    `unable to invalidate data of projection '${projectionName}': its table '${projection.dataTableName}' is not filled yet, so not all of its events are known`
                );
            }

            await assertRowAccess(db, caller, projection, id);

            const deployed = await getDeployedSchemas();
            const events = [...schema.events, ...deployed.flatMap(s => s.events)];
            await ensureArchiveTables(db);
            const { invalidation, archived } = await replaceEventData(db, events, projection, id);

            if (!invalidation.events.length) {
                return;
            }

            if (archived) {
                // S3 is not part of the transaction, and publishes must not wait for it
                context.runAfterCommit(() => rewriteArchivesOrLeaveToJob(tenantId));
            }

            const inserted = await db.query(
                /* sql */ `INSERT INTO event (name, payload) VALUES ($1, $2) RETURNING serial;`,
                [INVALIDATION_EVENT_NAME, JSON.stringify(invalidation)]
            );
            const serial = Number(inserted.rows[0]!.serial);

            // the tables of all deployments are in this database, each with its own fallbacks
            const tables = new Map(
                [...deployed.flatMap(s => s.projections), ...schema.projections].map(p => [
                    p.dataTableName,
                    p,
                ])
            );

            for (const target of tables.values()) {
                if (!(await tableExists(db, target.dataTableName))) {
                    continue;
                }

                const ids = await applyInvalidation(db, target, invalidation, serial);
                const changes = ids.map(id => ({
                    projectionName: target.name,
                    id,
                    serial,
                    deleted: false,
                }));

                context.runAfterCommit(() => notifyProjectionChanges(tenantId, changes));
            }
        });
    } catch (error) {
        // nothing was ever published for this tenant
        if (isDatabaseDoesNotExistError(error)) {
            return;
        }
        throw error;
    }
}

async function rewriteArchivesOrLeaveToJob(tenantId: string) {
    try {
        await rewriteArchives(tenantId);
    } catch (error) {
        console.error(
            `invalidated events of tenant ${tenantId} could not be replaced in their archives yet, the archive job tries again`,
            error
        );
    }
}

async function assertRowAccess(db: PoolClient, caller: Caller, projection: Projection, id: string) {
    if (!restrictionsOf(caller, projection).length) {
        return;
    }

    const { clauses, values } = restrictionClauses(caller, projection, 2);
    const result = await db.query(
        `SELECT 1 FROM ${projection.dataTableName} t WHERE t.id = $1 AND ${clauses.join(" AND ")};`,
        [id, ...values]
    );

    if (!result.rowCount) {
        throw new PermissionError(
            `not allowed to invalidate this row of projection '${projection.name}'`
        );
    }
}

async function getDeployedSchemas() {
    return await runInTransaction(
        "sequential",
        async db => {
            const result = await db.query(
                /* sql */ `SELECT schema FROM deployment WHERE NOT superseded ORDER BY promoted, created_at;`
            );
            return result.rows.map(row => row.schema as StoredDeploymentSchema);
        },
        "lockHolder"
    );
}

async function tableExists(db: PoolClient, name: string) {
    const result = await db.query(/* sql */ `SELECT to_regclass($1) AS name;`, [name]);
    return !!result.rows[0]!.name;
}

/**
 * Replaces the personal data of the events which belong to the row. For events which are in an
 * archive, the replacements are stored to be written to S3 after the commit.
 */
async function replaceEventData(
    db: PoolClient,
    events: Event[],
    projection: Projection,
    id: string
) {
    const tracked = await db.query(
        /* sql */ `SELECT t.serial, e.name, e.payload, a.name AS archived_name, a.ids, a.keys,
                EXISTS (
                    SELECT FROM event_archive r WHERE t.serial BETWEEN r.first_serial AND r.last_serial
                ) AS in_archive
            FROM ${TRACKING_TABLE_NAME} t
            LEFT JOIN event e ON e.serial = t.serial
            LEFT JOIN event_archive_gdpr a ON a.serial = t.serial
            WHERE t.data_table_name = $1 AND t.row_id = $2
            ORDER BY t.serial;`,
        [projection.dataTableName, id]
    );
    const invalidation: InvalidationPayload = { events: [] };
    let archived = false;

    for (const row of tracked.rows) {
        const stored = row.name !== null;
        const name = (row.name ?? row.archived_name) as string | null;

        if (name === null) {
            throw new Error(
                `unable to invalidate data: event ${row.serial} is neither in the event table nor known as archived`
            );
        }

        // of an archived event, only the ids and the names of its fields are in the database
        const payload = (stored ? row.payload : row.ids) as Record<string, unknown>;
        const fields = new Set(stored ? Object.keys(payload) : (row.keys as string[]));
        const keys = [projection.upsert[name], projection.delete?.[name]];
        const replacements: Record<string, unknown> = {};
        const otherOwners = new Set<string>();
        let owned = false;

        // another deployment might know more fields of the event which contain personal data
        for (const event of events.filter(event => event.name === name)) {
            for (const [field, setting] of Object.entries(event.gdpr ?? {})) {
                const owner = payload[setting!.owner];

                if (owner === id && keys.includes(setting!.owner)) {
                    owned = true;

                    if (fields.has(field)) {
                        replacements[field] = setting!.fallback;
                    }
                } else if (typeof owner === "string" && owner !== id) {
                    otherOwners.add(owner);
                }
            }
        }

        if (!owned) {
            continue;
        }

        if (stored) {
            await db.query(
                /* sql */ `UPDATE event SET payload = payload || $2::jsonb WHERE serial = $1;`,
                [row.serial, JSON.stringify(replacements)]
            );
        }

        // also for events which are still stored if their archive was started: it might be uploaded
        if (row.in_archive) {
            archived = true;
            await db.query(
                /* sql */ `INSERT INTO event_archive_rewrite (serial, replacements) VALUES ($1, $2)
                    ON CONFLICT (serial) DO UPDATE
                    SET replacements = event_archive_rewrite.replacements || excluded.replacements;`,
                [row.serial, JSON.stringify(replacements)]
            );
        }

        invalidation.events.push({ serial: Number(row.serial), skipIds: [...otherOwners] });
    }

    return { invalidation, archived };
}
