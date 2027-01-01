import { gunzipSync, gzipSync } from "node:zlib";
import type { PoolClient } from "pg";
import type { EventData } from "@/sequential/applyProjections";
import { hasGdprFields } from "@/sequential/gdpr/tracking";
import type { Event } from "@/sequential/types";
import { getObject } from "./s3";

/** an event as it is stored in an archive, one per line */
export interface ArchivedEvent {
    serial: number;
    name: string;
    payload: Record<string, unknown>;
    createdAt: string | null;
}

type Replacements = Map<number, Record<string, unknown>>;

/** the events per gzip member, so that a few of them can be read with a range request */
export const EVENTS_PER_BLOCK = 100;

/** where the events of a gzip member are in the archive, the bytes `offset` to `offset + length - 1` */
export type ArchiveBlock = { first: number; last: number; offset: number; length: number };

/** gzip members which follow each other are one valid gzip file */
export function encodeArchiveBlocks(events: ArchivedEvent[]) {
    const members: Buffer[] = [];
    const blocks: ArchiveBlock[] = [];
    let offset = 0;

    for (let start = 0; start < events.length; start += EVENTS_PER_BLOCK) {
        const chunk = events.slice(start, start + EVENTS_PER_BLOCK);
        const member = gzipSync(chunk.map(event => `${JSON.stringify(event)}\n`).join(""));

        blocks.push({
            first: chunk[0]!.serial,
            last: chunk.at(-1)!.serial,
            offset,
            length: member.length,
        });
        members.push(member);
        offset += member.length;
    }

    return { data: Buffer.concat(members), blocks };
}

export function encodeArchive(events: ArchivedEvent[]) {
    return encodeArchiveBlocks(events).data;
}

export function decodeArchive(data: Uint8Array): ArchivedEvent[] {
    return gunzipSync(data)
        .toString("utf8")
        .split("\n")
        .filter(line => line)
        .map(line => JSON.parse(line) as ArchivedEvent);
}

export function applyReplacements(events: ArchivedEvent[], replacements: Replacements) {
    return events.map(event => ({
        ...event,
        payload: { ...event.payload, ...replacements.get(event.serial) },
    }));
}

/**
 * The events after a serial, from the archives and the event table. `archived` events come from one
 * archive and are followed by more, without them the result is the next `limit` rows of the table.
 */
export async function readEvents(
    client: PoolClient,
    afterSerial: number,
    limit: number
): Promise<{ events: EventData[]; archived: boolean }> {
    const rows = await client.query(
        /* sql */ `SELECT serial, name, payload FROM event WHERE serial > $1 ORDER BY serial ASC LIMIT $2;`,
        [afterSerial, limit]
    );

    // only after reading the table: events are deleted from it in the same transaction which
    // completes their archive. So if there is no archive now, none of them was missing above
    const archive = await client.query(
        /* sql */ `SELECT first_serial, last_serial, object_key FROM event_archive
            WHERE complete AND last_serial > $1 ORDER BY first_serial LIMIT 1;`,
        [afterSerial]
    );
    const range = archive.rows[0];

    if (!range) {
        return {
            archived: false,
            events: rows.rows.map(row => ({
                name: row.name as string,
                payloadFields: row.payload as EventData["payloadFields"],
                serial: Number(row.serial),
            })),
        };
    }

    const events = await readArchive(client, {
        first: Number(range.first_serial),
        last: Number(range.last_serial),
        key: range.object_key as string,
    });

    return {
        archived: true,
        events: events
            .filter(event => event.serial > afterSerial)
            .map(event => ({
                name: event.name,
                payloadFields: event.payload as EventData["payloadFields"],
                serial: event.serial,
            })),
    };
}

/** the events of a complete archive, with the invalidated values which are not in it yet */
export async function readArchive(
    client: PoolClient,
    range: { first: number; last: number; key: string }
) {
    // before the download: a rewrite which finishes in between removes its replacements
    const replacements = await getReplacements(client, range.first, range.last);
    const events = applyReplacements(decodeArchive(await getObject(range.key)), replacements);

    if (events.at(-1)?.serial !== range.last) {
        throw new Error(`the event archive '${range.key}' does not end with event ${range.last}`);
    }

    return events;
}

/**
 * The wanted events of a complete archive, from the blocks which contain them. Falls back to the
 * whole archive if a block is not where the index says, as an invalidation rewrites the archive
 * and then the index.
 */
export async function readArchivedEvents(
    client: PoolClient,
    range: { first: number; last: number; key: string },
    blocks: ArchiveBlock[] | undefined,
    serials: number[]
): Promise<ArchivedEvent[]> {
    const wanted = new Set(serials);
    const needed = blocks?.filter(block => serials.some(s => s >= block.first && s <= block.last));

    if (!blocks || !needed?.length) {
        return (await readArchive(client, range)).filter(event => wanted.has(event.serial));
    }

    try {
        // before the download, see readArchive
        const replacements = await getReplacements(client, range.first, range.last);
        const events: ArchivedEvent[] = [];

        for (let start = 0; start < needed.length; start += 4) {
            const loaded = await Promise.all(
                needed.slice(start, start + 4).map(async block => {
                    const bytes = await getObject(
                        range.key,
                        `bytes=${block.offset}-${block.offset + block.length - 1}`
                    );
                    const decoded = decodeArchive(bytes);

                    if (
                        bytes.length !== block.length ||
                        decoded[0]?.serial !== block.first ||
                        decoded.at(-1)?.serial !== block.last
                    ) {
                        throw new Error("the index of the archive is outdated");
                    }

                    return decoded;
                })
            );

            events.push(...loaded.flat());
        }

        return applyReplacements(
            events.filter(event => wanted.has(event.serial)),
            replacements
        );
    } catch {
        return (await readArchive(client, range)).filter(event => wanted.has(event.serial));
    }
}

async function getReplacements(client: PoolClient, first: number, last: number) {
    const result = await client.query(
        /* sql */ `SELECT serial, replacements FROM event_archive_rewrite WHERE serial BETWEEN $1 AND $2;`,
        [first, last]
    );

    return new Map(
        result.rows.map(row => [Number(row.serial), row.replacements as Record<string, unknown>])
    );
}

/**
 * Keeps the ids of archived events with personal data in the database, by which invalidating finds
 * their owners. To be called in the transaction which archives or tracks them.
 *
 * @param events the events of all schemas which might declare owners
 */
export async function storeGdprReferences(
    client: PoolClient,
    schemaEvents: Event[],
    events: { serial: number; name: string; payload: Record<string, unknown> }[]
) {
    const references = events
        .filter(event =>
            hasGdprFields(
                schemaEvents.filter(e => e.name === event.name),
                event.name
            )
        )
        .map(event => {
            const idFields = schemaEvents
                .filter(schemaEvent => schemaEvent.name === event.name)
                .flatMap(schemaEvent => Object.entries(schemaEvent.payloadFields))
                .filter(([, type]) => typeof type === "string" && type.split("|")[0] === "ID")
                .map(([field]) => field);

            return {
                serial: event.serial,
                name: event.name,
                ids: Object.fromEntries(
                    idFields
                        .filter(field => typeof event.payload[field] === "string")
                        .map(field => [field, event.payload[field]])
                ),
                keys: Object.keys(event.payload),
            };
        });

    if (!references.length) {
        return;
    }

    // another deployment might know more ids of the same event
    await client.query(
        /* sql */ `INSERT INTO event_archive_gdpr (serial, name, ids, keys)
            SELECT serial, name, ids, ARRAY(SELECT jsonb_array_elements_text(keys))
            FROM jsonb_to_recordset($1::jsonb) AS r (serial BIGINT, name TEXT, ids JSONB, keys JSONB)
            ON CONFLICT (serial) DO UPDATE SET ids = event_archive_gdpr.ids || excluded.ids;`,
        [JSON.stringify(references)]
    );
}
