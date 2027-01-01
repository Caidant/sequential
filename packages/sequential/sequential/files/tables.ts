import type { PoolClient } from "pg";

export const FILE_TABLE_NAMES = [
    "sequential_file",
    "sequential_file_blob",
    "sequential_file_upload",
];

/** they are created once a tenant gets its first file */
export async function ensureFileTables(tenantDb: PoolClient) {
    const exists = await tenantDb.query(
        /* sql */ `SELECT bool_and(to_regclass(name) IS NOT NULL) AS all FROM unnest($1::text[]) AS name;`,
        [FILE_TABLE_NAMES]
    );

    if (exists.rows[0]!.all) {
        return;
    }

    // one query and so one transaction, "IF NOT EXISTS" alone fails if two run at the same time
    await tenantDb.query(/* sql */ `
        SELECT pg_advisory_xact_lock(hashtext('sequential_file_tables'));
        -- what a file id stands for. Several can share their content, with another name
        CREATE TABLE IF NOT EXISTS sequential_file (
            id VARCHAR(255) PRIMARY KEY,
            hash TEXT NOT NULL,
            size BIGINT NOT NULL,
            name TEXT NOT NULL,
            mime_type TEXT NOT NULL,
            -- who may see the file. Without any it is public: everyone with its url
            scopes TEXT[] NOT NULL,
            width INTEGER,
            height INTEGER,
            unreferenced_since TIMESTAMPTZ DEFAULT now(),
            marked_at TIMESTAMPTZ,
            UNIQUE (hash, size, name, mime_type, scopes)
        );
        -- contents which might be in S3 without a file which uses them: of an upload which is
        -- running or has failed, and of deleted files
        CREATE TABLE IF NOT EXISTS sequential_file_blob (
            hash TEXT NOT NULL,
            size BIGINT NOT NULL,
            PRIMARY KEY (hash, size)
        );
        -- uploads in chunks which are not completed
        CREATE TABLE IF NOT EXISTS sequential_file_upload (
            id VARCHAR(255) PRIMARY KEY,
            name TEXT NOT NULL,
            mime_type TEXT,
            scopes TEXT[] NOT NULL,
            size BIGINT NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
    `);
}

export async function fileTablesExist(db: PoolClient) {
    const result = await db.query(/* sql */ `SELECT to_regclass('sequential_file') AS name;`);
    return !!result.rows[0]!.name;
}
