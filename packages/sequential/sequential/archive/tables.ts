import type { PoolClient } from "pg";

export const ARCHIVE_TABLE_NAMES = ["event_archive", "event_archive_gdpr", "event_archive_rewrite"];

/** also for tenants which were created before there was archiving */
export async function ensureArchiveTables(tenantDb: PoolClient) {
    const exists = await tenantDb.query(
        /* sql */ `SELECT bool_and(to_regclass(name) IS NOT NULL) AS all FROM unnest($1::text[]) AS name;`,
        [ARCHIVE_TABLE_NAMES]
    );

    if (exists.rows[0]!.all) {
        return;
    }

    // one query and so one transaction, "IF NOT EXISTS" alone fails if two run at the same time
    await tenantDb.query(/* sql */ `
        SELECT pg_advisory_xact_lock(hashtext('event_archive_tables'));
        -- the ranges of events which are in S3. While an archive is not complete, its events are
        -- still in the event table
        CREATE TABLE IF NOT EXISTS event_archive (
            first_serial BIGINT PRIMARY KEY,
            last_serial BIGINT NOT NULL,
            object_key TEXT NOT NULL,
            complete BOOLEAN NOT NULL DEFAULT FALSE
        );
        -- what invalidating has to know about an archived event, so that it works without S3
        CREATE TABLE IF NOT EXISTS event_archive_gdpr (
            serial BIGINT PRIMARY KEY,
            name VARCHAR(255) NOT NULL,
            ids JSONB NOT NULL,
            keys TEXT[] NOT NULL
        );
        -- invalidated values which are not written to S3 yet
        CREATE TABLE IF NOT EXISTS event_archive_rewrite (
            serial BIGINT PRIMARY KEY,
            replacements JSONB NOT NULL
        );
    `);
}
