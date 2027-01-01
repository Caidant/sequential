import type { PoolClient } from "pg";
import type { ProjectionField } from "@/schema/types/projection";
import { isJsonbBackedField } from "@/sequential/schema";
import type { Event, Projection } from "@/sequential/types";

/** the event which is appended to the stream when personal data is invalidated */
export const INVALIDATION_EVENT_NAME = "$sequential.invalidated";

export const TRACKING_TABLE_NAME = "projection_gdpr_event";

/** contains no personal data, only which events were changed */
export type InvalidationPayload = {
    events: {
        serial: number;
        /** the other owners of personal data in the event, their own rows stay as they are */
        skipIds: string[];
    }[];
};

export async function createTrackingTable(tenantDb: PoolClient) {
    // which events with personal data have affected which row
    await tenantDb.query(/* sql */ `CREATE TABLE IF NOT EXISTS ${TRACKING_TABLE_NAME} (
        data_table_name VARCHAR(255) NOT NULL,
        row_id VARCHAR(255) NOT NULL,
        serial BIGINT NOT NULL,
        PRIMARY KEY (data_table_name, row_id, serial)
    );`);
    await tenantDb.query(
        /* sql */ `CREATE INDEX IF NOT EXISTS ${TRACKING_TABLE_NAME}_serial_idx ON ${TRACKING_TABLE_NAME} (data_table_name, serial);`
    );
}

export function hasGdprFields(events: Event[], eventName: string) {
    const gdpr = events.find(event => event.name === eventName)?.gdpr;
    return !!gdpr && Object.keys(gdpr).length > 0;
}

/** to be called in the transaction which applies the events to the rows */
export async function trackEvents(
    db: PoolClient,
    dataTableName: string,
    entries: { id: string; serial: number }[]
) {
    if (!entries.length) {
        return;
    }

    await db.query(
        /* sql */ `INSERT INTO ${TRACKING_TABLE_NAME} (data_table_name, row_id, serial)
            SELECT $1, * FROM unnest($2::text[], $3::bigint[])
            ON CONFLICT DO NOTHING;`,
        [dataTableName, entries.map(entry => entry.id), entries.map(entry => entry.serial)]
    );
}

/**
 * Sets the gdpr fields of the rows which the invalidated events have affected to their fallbacks.
 * Returns the ids of the changed rows.
 */
export async function applyInvalidation(
    db: PoolClient,
    projection: Pick<Projection, "dataTableName" | "fields" | "gdpr">,
    invalidation: InvalidationPayload,
    serial: number
): Promise<string[]> {
    const fields = Object.entries(projection.gdpr ?? {});
    if (!fields.length) {
        return [];
    }

    const skipIds = new Map(invalidation.events.map(event => [event.serial, event.skipIds]));
    const tracked = await db.query(
        /* sql */ `SELECT row_id, serial FROM ${TRACKING_TABLE_NAME} WHERE data_table_name = $1 AND serial = ANY($2::bigint[]);`,
        [projection.dataTableName, [...skipIds.keys()]]
    );
    const affected = tracked.rows
        .map(row => ({ id: row.row_id as string, serial: Number(row.serial) }))
        .filter(({ id, serial }) => !skipIds.get(serial)!.includes(id));

    if (!affected.length) {
        return [];
    }

    const values = fields.map(([name, fallback]) =>
        fallback !== null && isJsonbBackedField(projection.fields[name] as ProjectionField<string>)
            ? JSON.stringify(fallback)
            : fallback
    );
    const assignments = fields.map(([name], index) => `${name} = $${index + 3}`);
    const updated = await db.query(
        `UPDATE ${projection.dataTableName} SET ${assignments.join(", ")}, last_serial = GREATEST(last_serial, $2) WHERE id = ANY($1::text[]) RETURNING id;`,
        [[...new Set(affected.map(entry => entry.id))], serial, ...values]
    );

    // these rows are done with these events, a later invalidation must not reset them again
    await db.query(
        /* sql */ `DELETE FROM ${TRACKING_TABLE_NAME}
            WHERE data_table_name = $1
                AND (row_id, serial) IN (SELECT * FROM unnest($2::text[], $3::bigint[]));`,
        [projection.dataTableName, affected.map(e => e.id), affected.map(e => e.serial)]
    );

    return updated.rows.map(row => row.id as string);
}
