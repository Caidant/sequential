import type { PoolClient } from "pg";
import type { ProjectionField } from "@/schema/types/projection";
import { fileS3Settings, fileSettings } from "@/sequential/config";
import { migrate } from "@/sequential/db/migration";
import {
    isDatabaseDoesNotExistError,
    lockEventLogExclusiveInTransaction,
    lockSession,
    runInTransaction,
    runWithSession,
} from "@/sequential/db/postgres";
import { getDoneDataTableNames } from "@/sequential/events/done";
import { deleteObject } from "@/sequential/s3";
import { isFileField } from "@/sequential/schema";
import type { DeploymentSchema, StoredDeploymentSchema } from "@/sequential/types";
import { deleteUpload } from "./handler";
import { blobKey, blobLockName } from "./store";
import { fileTablesExist } from "./tables";

export interface FileCleanupResult {
    /** the number of files which were deleted, per tenant which had any */
    deleted: { tenantId: string; files: number }[];
    failed: { tenantId: string; error: string }[];
}

/** an upload in chunks which is not completed after this time is given up */
const UPLOAD_MAX_AGE_HOURS = 24;

/**
 * Marks the files of all tenants which no projection references for `files.unusedAfterDays`, and
 * deletes the marked ones which are still not referenced after `files.deleteAfterDays`. A marked
 * file which is referenced again is unmarked.
 */
export async function cleanupFiles(schema: DeploymentSchema): Promise<FileCleanupResult> {
    const settings = fileSettings();
    const result: FileCleanupResult = { deleted: [], failed: [] };

    await migrate();

    const tenants = await runInTransaction("sequential", db =>
        db.query(/* sql */ `SELECT id FROM tenant ORDER BY id;`)
    );

    for (const tenantId of tenants.rows.map(row => row.id as string)) {
        try {
            const files = await cleanupTenant(tenantId, schema, settings);

            if (files) {
                result.deleted.push({ tenantId, files });
            }
        } catch (error) {
            // the database of the tenant was removed
            if (isDatabaseDoesNotExistError(error)) {
                continue;
            }

            console.error(`cleaning up the files of tenant ${tenantId} failed`, error);
            result.failed.push({ tenantId, error: (error as Error).message });
        }
    }

    return result;
}

type Settings = ReturnType<typeof fileSettings>;
type Transaction = <T>(run: () => Promise<T>) => Promise<T>;

async function cleanupTenant(tenantId: string, schema: DeploymentSchema, settings: Settings) {
    return await runWithSession(`s_${tenantId}`, async (client, transaction) => {
        if (!(await fileTablesExist(client))) {
            return 0;
        }

        await lockSession(client, "sequential_file_cleanup");

        const deleted = await updateFiles(client, transaction, tenantId, schema, settings);
        await deleteUnusedBlobs(client, tenantId);
        await deleteExpiredUploads(client, tenantId);

        return deleted;
    });
}

async function updateFiles(
    client: PoolClient,
    transaction: Transaction,
    tenantId: string,
    schema: DeploymentSchema,
    settings: Settings
) {
    const due = await transaction(async () => {
        if (!(await collectReferences(client, tenantId, schema))) {
            return 0;
        }

        await client.query(/* sql */ `UPDATE sequential_file f
                SET unreferenced_since = NULL, marked_at = NULL
                WHERE (unreferenced_since IS NOT NULL OR marked_at IS NOT NULL)
                    AND EXISTS (SELECT FROM sequential_file_reference r WHERE r.id = f.id);`);
        await client.query(/* sql */ `UPDATE sequential_file f
                SET unreferenced_since = now()
                WHERE unreferenced_since IS NULL
                    AND NOT EXISTS (SELECT FROM sequential_file_reference r WHERE r.id = f.id);`);

        const result = await client.query(
            /* sql */ `SELECT count(*) AS count FROM sequential_file
                WHERE marked_at <= now() - make_interval(secs => $1);`,
            [settings.deleteAfterSeconds]
        );

        // after counting, so that a file is never marked and deleted by the same run
        await client.query(
            /* sql */ `UPDATE sequential_file
                SET marked_at = now()
                WHERE marked_at IS NULL
                    AND unreferenced_since <= now() - make_interval(secs => $1);`,
            [settings.unusedAfterSeconds]
        );

        return Number(result.rows[0]!.count);
    });

    if (!due) {
        return 0;
    }

    return await transaction(async () => {
        // Publishes wait from here on, so that none can reference a file between the check and its
        // deletion. Only taken if there is something to delete.
        await lockEventLogExclusiveInTransaction(client);

        if (!(await collectReferences(client, tenantId, schema))) {
            return 0;
        }

        // referenced by a publish which was still running during the check above
        await client.query(/* sql */ `UPDATE sequential_file f
                SET unreferenced_since = NULL, marked_at = NULL
                WHERE EXISTS (SELECT FROM sequential_file_reference r WHERE r.id = f.id);`);

        const deleted = await client.query(
            /* sql */ `WITH deleted AS (
                    DELETE FROM sequential_file f
                    WHERE f.marked_at <= now() - make_interval(secs => $1)
                        AND NOT EXISTS (SELECT FROM sequential_file_reference r WHERE r.id = f.id)
                    RETURNING hash, size
                ), blobs AS (
                    INSERT INTO sequential_file_blob (hash, size)
                    SELECT DISTINCT hash, size FROM deleted
                    ON CONFLICT DO NOTHING
                )
                SELECT count(*) AS count FROM deleted;`,
            [settings.deleteAfterSeconds]
        );

        return Number(deleted.rows[0]!.count);
    });
}

/**
 * Fills the temporary table `sequential_file_reference` with the ids in all file fields of all
 * deployments, until the end of the transaction. False if the references are not known for sure.
 */
async function collectReferences(client: PoolClient, tenantId: string, schema: DeploymentSchema) {
    const deployed = await runInTransaction(
        "sequential",
        async db => {
            const result = await db.query(
                /* sql */ `SELECT schema FROM deployment WHERE NOT superseded;`
            );
            return result.rows.map(row => row.schema as StoredDeploymentSchema);
        },
        "lockHolder"
    );

    // without deployments nothing is known, and a table which is still being filled will reference
    // files which look unused now
    const done = await getDoneDataTableNames(tenantId);
    if (
        !deployed.length ||
        deployed.some(s => s.projections.some(p => !done.has(p.dataTableName)))
    ) {
        return false;
    }

    await client.query(
        /* sql */ `CREATE TEMPORARY TABLE sequential_file_reference (id TEXT) ON COMMIT DROP;`
    );

    const projections = [...deployed.flatMap(s => s.projections), ...schema.projections];
    const selects = new Set(
        projections.flatMap(projection =>
            Object.entries(projection.fields).flatMap(([name, field]) =>
                filePaths(field!).map(path => referenceSelect(projection.dataTableName, name, path))
            )
        )
    );

    for (const select of selects) {
        const exists = await client.query(/* sql */ `SELECT to_regclass($1) AS name;`, [
            select.table,
        ]);

        if (exists.rows[0]!.name) {
            await client.query(
                `INSERT INTO sequential_file_reference ${select.sql}`,
                select.values
            );
        }
    }

    return true;
}

/** the jsonpaths of the file ids inside of a value of this field, "$" for the value itself */
function filePaths(field: ProjectionField<string>, path = "$"): string[] {
    if (isFileField(field)) {
        return [path];
    }

    if (typeof field === "string" || "projection" in field) {
        return [];
    }

    if ("elementType" in field) {
        return filePaths(field.elementType!, `${path}[*]`);
    }

    return Object.entries(field.data!).flatMap(([name, child]) =>
        filePaths(child!, `${path}.${JSON.stringify(name)}`)
    );
}

function referenceSelect(table: string, column: string, path: string) {
    return path === "$"
        ? { table, sql: `SELECT ${column} FROM ${table} WHERE ${column} IS NOT NULL;`, values: [] }
        : {
              table,
              sql: `SELECT value #>> '{}' FROM ${table}, jsonb_path_query(${column}, $1::jsonpath) AS value;`,
              values: [path],
          };
}

async function deleteUnusedBlobs(client: PoolClient, tenantId: string) {
    const blobs = await client.query(/* sql */ `SELECT hash, size FROM sequential_file_blob;`);

    for (const row of blobs.rows) {
        const hash = row.hash as string;
        const size = Number(row.size);
        const lockName = blobLockName(hash, size);

        // waits for an upload of the same content, which might need it again
        await lockSession(client, lockName);

        try {
            const used = await client.query(
                /* sql */ `SELECT 1 FROM sequential_file WHERE hash = $1 AND size = $2 LIMIT 1;`,
                [hash, size]
            );

            if (!used.rowCount) {
                await deleteObject(fileS3Settings(), blobKey(tenantId, hash, size));
            }

            await client.query(
                /* sql */ `DELETE FROM sequential_file_blob WHERE hash = $1 AND size = $2;`,
                [hash, size]
            );
        } finally {
            await client.query(/* sql */ `SELECT pg_advisory_unlock(hashtext($1));`, [lockName]);
        }
    }
}

async function deleteExpiredUploads(client: PoolClient, tenantId: string) {
    const uploads = await client.query(
        /* sql */ `SELECT id, size FROM sequential_file_upload
            WHERE created_at < now() - make_interval(hours => $1);`,
        [UPLOAD_MAX_AGE_HOURS]
    );

    for (const row of uploads.rows) {
        await deleteUpload(tenantId, row.id as string, Number(row.size));
    }
}
