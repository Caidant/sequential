import type { PoolClient } from "pg";
import type { EventPayloadOf } from "@/schema/types/event";
import type { Caller } from "@/schema/types/permission";
import {
    readArchivedEvents,
    type ArchiveBlock,
    type ArchivedEvent,
} from "@/sequential/archive/events";
import { getObject } from "@/sequential/archive/s3";
import { ensureArchiveTables } from "@/sequential/archive/tables";
import { projectionDataById } from "@/sequential/data";
import { runWithDbOrTenant, type DbOrTenant } from "@/sequential/db/postgres";
import { canReadEvent } from "@/sequential/permissions";
import type { DeploymentSchema, Event } from "@/sequential/types";
import { decodeIndex, HISTORY_ARCHIVE_TABLE_NAME, HISTORY_TABLE_NAME, rowsKeyOf } from "./history";

export const DEFAULT_HISTORY_LIMIT = 100;
export const MAX_HISTORY_LIMIT = 1000;
/** archives which are downloaded at the same time */
const DOWNLOADS = 4;

export type RowEvent = EventPayloadOf<Event> & {
    serial: number;
    createdAt: string | null;
};

export type RowEvents = {
    /** the events the caller may read, by serial. A page can have less than `limit` of them */
    events: RowEvent[];
    /** pass it as `after` for the next page, null for the last one */
    next: number | null;
};

interface Archive {
    first: number;
    last: number;
    key: string;
}

/**
 * The events which have changed a row, newest first unless `direction` is "asc". Needs `history` on the projection and the
 * permission to read the row. Events without a `read` scope the caller has are left out.
 */
export async function getRowEvents(
    schema: DeploymentSchema,
    dbOrTenant: DbOrTenant,
    caller: Caller,
    projectionName: string,
    id: string,
    options: { after?: number; limit?: number; direction?: "asc" | "desc" } = {}
): Promise<RowEvents> {
    const projection = schema.projections.find(p => p.name === projectionName);

    if (!projection) {
        throw new Error(`projection '${projectionName}' does not exist`);
    }

    if (!projection.history) {
        throw new Error(`projection '${projectionName}' has no history`);
    }

    const direction = options.direction ?? "desc";
    const limit = options.limit ?? DEFAULT_HISTORY_LIMIT;
    // the serial to continue behind, in the direction of the page
    const after = options.after ?? (direction === "asc" ? 0 : Number.MAX_SAFE_INTEGER);

    if (direction !== "asc" && direction !== "desc") {
        throw new Error('direction has to be "asc" or "desc"');
    }

    if (!Number.isSafeInteger(after) || after < 0) {
        throw new Error("after has to be the next of a previous page");
    }

    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_HISTORY_LIMIT) {
        throw new Error(`limit has to be an integer from 1 to ${MAX_HISTORY_LIMIT}`);
    }

    return await runWithDbOrTenant(dbOrTenant, async db => {
        // checks the permissions of the caller for the row
        if (!(await projectionDataById(schema, db, caller, projectionName, id))) {
            return { events: [], next: null };
        }

        await ensureArchiveTables(db);

        // one more than the page, to know whether there is a next one
        const { serials, blocks } = await getSerials(
            db,
            projection.dataTableName,
            id,
            after,
            limit + 1,
            direction
        );
        const page = serials.slice(0, limit);
        const events = await getEvents(db, page, blocks);

        return {
            events: events
                .filter(event =>
                    canReadEvent(
                        caller,
                        schema.events.find(e => e.name === event.name)
                    )
                )
                .map(event => ({
                    serial: event.serial,
                    createdAt: event.createdAt,
                    name: event.name,
                    payloadFields: event.payload,
                })) as RowEvent[],
            next: serials.length > limit ? page.at(-1)! : null,
        };
    });
}

/** the next serials of the row in the direction, from the database and from the archives */
async function getSerials(
    db: PoolClient,
    dataTableName: string,
    id: string,
    after: number,
    count: number,
    direction: "asc" | "desc"
) {
    const asc = direction === "asc";
    const current = await db.query(
        /* sql */ `SELECT serial FROM ${HISTORY_TABLE_NAME}
            WHERE data_table_name = $1 AND row_id = $2 AND serial ${asc ? ">" : "<"} $3
            ORDER BY serial ${asc ? "ASC" : "DESC"} LIMIT $4;`,
        [dataTableName, id, after, count]
    );
    const serials = current.rows.map(row => Number(row.serial));
    // the archives have the oldest events, so recent pages usually need none of them. A table
    // which was filled after an event was archived has its rows in the database, so both are merged
    const farthest = serials.length === count ? serials.at(-1)! : null;
    const archives = (await getArchivesOfRow(db, dataTableName, id, after, direction)).filter(
        archive => farthest === null || (asc ? archive.first < farthest : archive.last > farthest)
    );
    const blocks = new Map<string, ArchiveBlock[]>();
    const isAfter = (serial: number) => (asc ? serial > after : serial < after);
    let archived = 0;

    // only archives which contain the row, in order and only as many as the page needs
    for (let start = 0; start < archives.length && archived < count; start += DOWNLOADS) {
        const chunk = archives.slice(start, start + DOWNLOADS);
        const indexes = await Promise.all(
            chunk.map(async archive => decodeIndex(await getObject(rowsKeyOf(archive.key))))
        );

        for (const [i, index] of indexes.entries()) {
            const found = index.rows[dataTableName]?.[id]?.filter(isAfter) ?? [];
            serials.push(...found);
            archived += found.length;
            blocks.set(chunk[i]!.key, index.blocks);
        }
    }

    return {
        serials: [...new Set(serials)].sort((a, b) => (asc ? a - b : b - a)).slice(0, count),
        blocks,
    };
}

/** the archives in which events of the row were archived, in the direction */
async function getArchivesOfRow(
    db: PoolClient,
    dataTableName: string,
    id: string,
    after: number,
    direction: "asc" | "desc"
): Promise<Archive[]> {
    const asc = direction === "asc";
    const result = await db.query(
        /* sql */ `SELECT a.first_serial, a.last_serial, a.object_key
            FROM ${HISTORY_ARCHIVE_TABLE_NAME} r
            JOIN event_archive a ON a.first_serial = r.archive_first
            WHERE r.data_table_name = $1 AND r.row_id = $2 AND a.complete
                AND ${asc ? "a.last_serial > $3" : "a.first_serial < $3"}
            ORDER BY a.first_serial ${asc ? "ASC" : "DESC"};`,
        [dataTableName, id, after]
    );

    return result.rows.map(row => ({
        first: Number(row.first_serial),
        last: Number(row.last_serial),
        key: row.object_key as string,
    }));
}

async function getArchives(db: PoolClient, after: number): Promise<Archive[]> {
    const result = await db.query(
        /* sql */ `SELECT first_serial, last_serial, object_key FROM event_archive
            WHERE complete AND last_serial > $1 ORDER BY first_serial;`,
        [after]
    );

    return result.rows.map(row => ({
        first: Number(row.first_serial),
        last: Number(row.last_serial),
        key: row.object_key as string,
    }));
}

async function getEvents(
    db: PoolClient,
    serials: number[],
    blocks: Map<string, ArchiveBlock[]>
): Promise<ArchivedEvent[]> {
    if (!serials.length) {
        return [];
    }

    const result = await db.query(
        /* sql */ `SELECT serial, name, payload, to_json(created_at AT TIME ZONE 'UTC') #>> '{}' AS created_at
            FROM event WHERE serial = ANY($1::bigint[]);`,
        [serials]
    );
    const found = new Map<number, ArchivedEvent>(
        result.rows.map(row => [
            Number(row.serial),
            {
                serial: Number(row.serial),
                name: row.name as string,
                payload: row.payload as Record<string, unknown>,
                createdAt: row.created_at === null ? null : `${row.created_at as string}Z`,
            },
        ])
    );
    const missing = serials.filter(serial => !found.has(serial));

    if (missing.length) {
        // only after reading the table: events are deleted from it in the same transaction which
        // completes their archive
        const archives = (await getArchives(db, Math.min(...missing) - 1)).filter(archive =>
            missing.some(serial => serial >= archive.first && serial <= archive.last)
        );

        for (let start = 0; start < archives.length; start += DOWNLOADS) {
            const loaded = await Promise.all(
                archives.slice(start, start + DOWNLOADS).map(archive =>
                    readArchivedEvents(
                        db,
                        archive,
                        blocks.get(archive.key),
                        missing.filter(s => s >= archive.first && s <= archive.last)
                    )
                )
            );

            for (const event of loaded.flat()) {
                found.set(event.serial, event);
            }
        }
    }

    return serials.flatMap(serial => found.get(serial) ?? []);
}
