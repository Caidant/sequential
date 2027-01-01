import { gunzipSync, gzipSync } from "node:zlib";
import type { PoolClient } from "pg";
import type { ArchiveBlock } from "@/sequential/archive/events";

/** which events have changed which row of a projection with `history` */
export const HISTORY_TABLE_NAME = "projection_row_event";

/** in which archives the events of a row are, once their rows are moved to S3 */
export const HISTORY_ARCHIVE_TABLE_NAME = "projection_row_archive";

/** the serials of the events of one archive by data table and row id */
export type ArchivedRows = Record<string, Record<string, number[]>>;

export async function createHistoryTable(tenantDb: PoolClient) {
    await tenantDb.query(/* sql */ `CREATE TABLE IF NOT EXISTS ${HISTORY_TABLE_NAME} (
        data_table_name VARCHAR(255) NOT NULL,
        row_id VARCHAR(255) NOT NULL,
        serial BIGINT NOT NULL,
        PRIMARY KEY (data_table_name, row_id, serial)
    );`);
    await tenantDb.query(/* sql */ `CREATE TABLE IF NOT EXISTS ${HISTORY_ARCHIVE_TABLE_NAME} (
        data_table_name VARCHAR(255) NOT NULL,
        row_id VARCHAR(255) NOT NULL,
        archive_first BIGINT NOT NULL,
        PRIMARY KEY (data_table_name, row_id, archive_first)
    );`);
    // archiving moves the rows of a range of serials
    await tenantDb.query(
        /* sql */ `CREATE INDEX IF NOT EXISTS ${HISTORY_TABLE_NAME}_serial_idx ON ${HISTORY_TABLE_NAME} (serial);`
    );
}

/** to be called in the transaction which applies the events to the rows */
export async function trackHistory(
    db: PoolClient,
    dataTableName: string,
    entries: { id: string; serial: number }[]
) {
    if (!entries.length) {
        return;
    }

    await db.query(
        /* sql */ `INSERT INTO ${HISTORY_TABLE_NAME} (data_table_name, row_id, serial)
            SELECT $1, * FROM unnest($2::text[], $3::bigint[])
            ON CONFLICT DO NOTHING;`,
        [dataTableName, entries.map(entry => entry.id), entries.map(entry => entry.serial)]
    );
}

/** the key of the rows of an archive, next to the one of its events */
export function rowsKeyOf(eventsKey: string) {
    return eventsKey.replace(/\.jsonl\.gz$/, ".rows.json.gz");
}

/** the rows in the database which belong to the events of a range, in a stable order */
export async function getRowsOfRange(client: PoolClient, first: number, last: number) {
    const result = await client.query(
        /* sql */ `SELECT data_table_name, row_id, serial FROM ${HISTORY_TABLE_NAME}
            WHERE serial BETWEEN $1 AND $2 ORDER BY data_table_name, row_id, serial;`,
        [first, last]
    );
    // without a prototype: a row id like "constructor" must not find something which is not a row
    const newRecord = <T>() => Object.create(null) as Record<string, T>;
    const rows: ArchivedRows = newRecord();

    for (const row of result.rows) {
        const tables = (rows[row.data_table_name as string] ??= newRecord());
        (tables[row.row_id as string] ??= []).push(Number(row.serial));
    }

    return rows;
}

/** what is stored next to an archive: its rows, and where its events are for range requests */
export type ArchiveIndex = { rows: ArchivedRows; blocks: ArchiveBlock[] };

export function encodeIndex(index: ArchiveIndex) {
    return gzipSync(JSON.stringify(index));
}

export function decodeIndex(data: Uint8Array) {
    return JSON.parse(gunzipSync(data).toString("utf8")) as ArchiveIndex;
}

/**
 * Replaces the rows of the events of a range with one per row and archive, which tells where to
 * look. To be called in the transaction which deletes the events.
 */
export async function moveRowsToArchive(client: PoolClient, first: number, last: number) {
    await client.query(
        /* sql */ `INSERT INTO ${HISTORY_ARCHIVE_TABLE_NAME} (data_table_name, row_id, archive_first)
            SELECT DISTINCT data_table_name, row_id, $1::bigint FROM ${HISTORY_TABLE_NAME}
            WHERE serial BETWEEN $1 AND $2
            ON CONFLICT DO NOTHING;`,
        [first, last]
    );
    await client.query(
        /* sql */ `DELETE FROM ${HISTORY_TABLE_NAME} WHERE serial BETWEEN $1 AND $2;`,
        [first, last]
    );
}
