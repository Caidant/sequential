import type { PoolClient } from "pg";
import { lockSession, runWithSession } from "@/sequential/db/postgres";
import { decodeIndex, encodeIndex, rowsKeyOf } from "@/sequential/history/history";
import { applyReplacements, decodeArchive, encodeArchiveBlocks, type ArchiveBlock } from "./events";
import { getObject, putObject, S3Error } from "./s3";

/** held by everyone who writes objects of the archives of a tenant */
export const ARCHIVE_LOCK = "event_archive";

/** writes the invalidated values of a tenant to S3 */
export async function rewriteArchives(tenantId: string) {
    await runWithSession(`s_${tenantId}`, async client => {
        await lockSession(client, ARCHIVE_LOCK);
        await rewriteArchivesLocked(client);
    });
}

/** to be called while holding the archive lock */
export async function rewriteArchivesLocked(client: PoolClient) {
    const pending =
        await client.query(/* sql */ `SELECT a.object_key, a.complete, jsonb_object_agg(r.serial, r.replacements) AS replacements
            FROM event_archive_rewrite r
            JOIN event_archive a ON r.serial BETWEEN a.first_serial AND a.last_serial
            GROUP BY a.object_key, a.complete;`);

    for (const row of pending.rows) {
        const key = row.object_key as string;
        const bySerial = row.replacements as Record<string, Record<string, unknown>>;
        const replacements = new Map(
            Object.entries(bySerial).map(([serial, values]) => [Number(serial), values])
        );

        let data: Uint8Array | null = null;

        try {
            data = await getObject(key);
        } catch (error) {
            // an archive which was never uploaded contains nothing to replace
            if (row.complete || !(error instanceof S3Error) || error.status !== 404) {
                throw error;
            }
        }

        if (data) {
            const { data: rewritten, blocks } = encodeArchiveBlocks(
                applyReplacements(decodeArchive(data), replacements)
            );
            await putObject(key, rewritten);
            await rewriteIndex(key, blocks);
        }

        // values which another invalidation has added meanwhile stay for the next run
        await client.query(
            /* sql */ `DELETE FROM event_archive_rewrite r
                USING jsonb_each($1::jsonb) AS done (serial, replacements)
                WHERE r.serial = done.serial::bigint AND r.replacements = done.replacements;`,
            [JSON.stringify(bySerial)]
        );
    }
}

/** the positions of the events have changed, the rows have not */
async function rewriteIndex(key: string, blocks: ArchiveBlock[]) {
    const indexKey = rowsKeyOf(key);

    try {
        const index = decodeIndex(await getObject(indexKey));
        await putObject(indexKey, encodeIndex({ ...index, blocks }));
    } catch (error) {
        // an archive without rows has no index
        if (!(error instanceof S3Error) || error.status !== 404) {
            throw error;
        }
    }
}
