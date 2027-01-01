import type { PoolClient } from "pg";
import { archiveThresholds, s3Settings } from "@/sequential/config";
import { migrate } from "@/sequential/db/migration";
import {
    lockEventLogExclusiveInTransaction,
    lockSession,
    runInTransaction,
    runWithSession,
} from "@/sequential/db/postgres";
import { getDoneDataTableNames } from "@/sequential/events/done";
import {
    encodeIndex,
    getRowsOfRange,
    moveRowsToArchive,
    rowsKeyOf,
} from "@/sequential/history/history";
import type { Event, StoredDeploymentSchema } from "@/sequential/types";
import { encodeArchiveBlocks, storeGdprReferences, type ArchivedEvent } from "./events";
import { ARCHIVE_LOCK, rewriteArchivesLocked } from "./rewrite";
import { getObject, putObject } from "./s3";
import { ensureArchiveTables } from "./tables";

export interface ArchiveResult {
    /** the number of archives which were completed, per tenant which got any */
    archived: { tenantId: string; archives: number }[];
    failed: { tenantId: string; error: string }[];
}

type Thresholds = NonNullable<ReturnType<typeof archiveThresholds>>;
type Transaction = <T>(run: () => Promise<T>) => Promise<T>;

/**
 * Moves the events of all tenants which are old enough to S3, in full batches, and finishes the
 * rewrites of invalidated events which have failed before.
 */
export async function archiveEvents(schemaEvents: Event[]): Promise<ArchiveResult> {
    const thresholds = archiveThresholds();
    const result: ArchiveResult = { archived: [], failed: [] };

    await migrate();

    const tenants = await runInTransaction("sequential", db =>
        db.query(/* sql */ `SELECT id FROM tenant ORDER BY id;`)
    );

    for (const tenantId of tenants.rows.map(row => row.id as string)) {
        let archives = 0;

        try {
            for (;;) {
                const step = await archiveStep(tenantId, schemaEvents, thresholds);

                if (step === "done") {
                    break;
                }

                if (step === "archived") {
                    archives++;
                }
            }
        } catch (error) {
            console.error(`archiving the events of tenant ${tenantId} failed`, error);
            result.failed.push({ tenantId, error: (error as Error).message });
        }

        if (archives) {
            result.archived.push({ tenantId, archives });
        }
    }

    return result;
}

/** at most one archive, the lock is released in between so that invalidations don't wait for all */
async function archiveStep(tenantId: string, schemaEvents: Event[], thresholds: Thresholds | null) {
    return await runWithSession(`s_${tenantId}`, async (client, transaction) => {
        await lockSession(client, ARCHIVE_LOCK);
        await ensureArchiveTables(client);
        await rewriteArchivesLocked(client);

        const deployed = await getDeployedSchemas();

        // a deployment which fills its tables reads the event log, it is left alone meanwhile
        const done = await getDoneDataTableNames(tenantId);
        const filling = deployed.some(schema =>
            schema.projections.some(projection => !done.has(projection.dataTableName))
        );

        if (filling) {
            return "done";
        }

        // one which was started before and not completed comes first
        const range =
            (await getIncompleteArchive(client)) ??
            (thresholds && (await startArchive(client, transaction, tenantId, thresholds)));

        if (!range) {
            return "done";
        }

        const { data: uploaded, blocks } = encodeArchiveBlocks(await getEventsOf(client, range));
        await putObject(range.key, uploaded);

        // the events are deleted afterwards, so make sure that they can be read back
        if (!uploaded.equals(await getObject(range.key))) {
            throw new Error(`the uploaded event archive '${range.key}' differs from its events`);
        }

        // which rows the events have changed, so that the history of a row can be read from S3
        const rowsKey = rowsKeyOf(range.key);
        const rows = await getRowsOfRange(client, range.first, range.last);
        const uploadedRows = encodeIndex({ rows, blocks });

        // without projections with a history there is nothing to keep
        if (Object.keys(rows).length) {
            await putObject(rowsKey, uploadedRows);

            if (!uploadedRows.equals(await getObject(rowsKey))) {
                throw new Error(`the uploaded row archive '${rowsKey}' differs from its rows`);
            }
        }

        return await transaction(async () => {
            // no invalidation may change the events between comparing and deleting them
            await lockEventLogExclusiveInTransaction(client);
            const events = await getEventsOf(client, range);

            // an invalidation has changed them since the upload, so they are uploaded again
            if (
                !uploaded.equals(encodeArchiveBlocks(events).data) ||
                !uploadedRows.equals(
                    encodeIndex({
                        rows: await getRowsOfRange(client, range.first, range.last),
                        blocks,
                    })
                )
            ) {
                return "changed";
            }

            const knownEvents = [...schemaEvents, ...deployed.flatMap(schema => schema.events)];
            await storeGdprReferences(client, knownEvents, events);
            await moveRowsToArchive(client, range.first, range.last);
            await client.query(/* sql */ `DELETE FROM event WHERE serial BETWEEN $1 AND $2;`, [
                range.first,
                range.last,
            ]);
            await client.query(
                /* sql */ `UPDATE event_archive SET complete = TRUE WHERE first_serial = $1;`,
                [range.first]
            );

            return "archived";
        });
    });
}

interface Range {
    first: number;
    last: number;
    key: string;
}

async function getDeployedSchemas() {
    return await runInTransaction("sequential", async db => {
        const result = await db.query(
            /* sql */ `SELECT schema FROM deployment WHERE NOT superseded;`
        );
        return result.rows.map(row => row.schema as StoredDeploymentSchema);
    });
}

async function getIncompleteArchive(client: PoolClient): Promise<Range | null> {
    const result = await client.query(
        /* sql */ `SELECT first_serial, last_serial, object_key FROM event_archive WHERE NOT complete;`
    );
    const row = result.rows[0];

    return row
        ? {
              first: Number(row.first_serial),
              last: Number(row.last_serial),
              key: row.object_key as string,
          }
        : null;
}

/** the range of the next archive, or null as long as there is no full batch of old events */
async function findFullBatch(client: PoolClient, { batchSize, olderThanSeconds }: Thresholds) {
    const result = await client.query(
        /* sql */ `SELECT count(*) AS count, min(serial) AS first, max(serial) AS last,
                bool_and(created_at < now() - make_interval(secs => $2)) AS old
            FROM (SELECT serial, created_at FROM event ORDER BY serial LIMIT $1) batch;`,
        [batchSize, olderThanSeconds]
    );
    const row = result.rows[0]!;

    return Number(row.count) === batchSize && row.old
        ? { first: Number(row.first), last: Number(row.last) }
        : null;
}

/**
 * Stores the range before anything is uploaded, so that a run which fails is continued with the
 * same object and leaves none behind which nobody knows of.
 */
async function startArchive(
    client: PoolClient,
    transaction: Transaction,
    tenantId: string,
    thresholds: Thresholds
): Promise<Range | null> {
    // without pausing the publishes, as there is usually nothing to do
    if (!(await findFullBatch(client, thresholds))) {
        return null;
    }

    return await transaction(async () => {
        // a running publish might have a lower serial which is not committed yet
        await lockEventLogExclusiveInTransaction(client);
        const batch = await findFullBatch(client, thresholds);

        if (!batch) {
            return null;
        }

        const serial = (value: number) => String(value).padStart(19, "0");
        const key = `${s3Settings().prefix}${tenantId}/events/${serial(batch.first)}-${serial(batch.last)}.jsonl.gz`;

        await client.query(
            /* sql */ `INSERT INTO event_archive (first_serial, last_serial, object_key) VALUES ($1, $2, $3);`,
            [batch.first, batch.last, key]
        );

        return { ...batch, key };
    });
}

async function getEventsOf(client: PoolClient, range: Range): Promise<ArchivedEvent[]> {
    const result = await client.query(
        /* sql */ `SELECT serial, name, payload, to_json(created_at AT TIME ZONE 'UTC') #>> '{}' AS created_at
            FROM event WHERE serial BETWEEN $1 AND $2 ORDER BY serial;`,
        [range.first, range.last]
    );

    return result.rows.map(row => ({
        serial: Number(row.serial),
        name: row.name as string,
        payload: row.payload as Record<string, unknown>,
        createdAt: row.created_at === null ? null : `${row.created_at as string}Z`,
    }));
}
