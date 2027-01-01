import type { PoolClient } from "pg";
import type { EventField, EventPayloadOf } from "@/schema/types/event";
import type { ProjectionField, ProjectionPayload } from "@/schema/types/projection";
import { mapRowToProjectionFields, projectionDataById } from "./data";
import {
    applyInvalidation,
    hasGdprFields,
    INVALIDATION_EVENT_NAME,
    trackEvents,
    type InvalidationPayload,
} from "./gdpr/tracking";
import { trackHistory } from "./history/history";
import { SYSTEM } from "./permissions";
import { isJsonbBackedField } from "./schema";
import type { DeploymentSchema, Event, Projection, ProjectionByName } from "./types";

export type AppliedProjectionChange = {
    projectionName: string;
    id: string;
    serial?: number;
    deleted: boolean;
};

export type EventData = EventPayloadOf<Event> & {
    serial: number;
};

/** the fields of a row, their types are only known by the projection */
type RowData = ProjectionPayload<any>;

/**
 * Applies a new event to the rows it affects.
 *
 * The caller, or the publisher which calls its webhook, has to hold the locks of these rows since
 * before the serial of the event was assigned. This way the events of a row arrive in order.
 */
export async function applyProjections(
    db: PoolClient,
    schema: DeploymentSchema,
    event: EventData,
    skipDataTableNames: string[] = [],
    onChange?: (change: AppliedProjectionChange) => void
) {
    const normalizedEvent = getEventForCurrentConfig(schema, event);
    if (!normalizedEvent) {
        return;
    }

    const projections = schema.projections.filter(
        projection => !skipDataTableNames.includes(projection.dataTableName)
    );

    for (const { projection, id } of getAffectedEntities(projections, normalizedEvent)) {
        const existing = await projectionDataById(schema, db, SYSTEM, projection.name, id, {
            metadata: "all",
        });

        // the event is applied to this row already
        if (event.serial <= Number(existing?.metadata.lastSerial ?? 0)) {
            continue;
        }

        if (hasGdprFields(schema.events, event.name)) {
            await trackEvents(db, projection.dataTableName, [{ id, serial: event.serial }]);
        }

        const data = nextData(projection, id, normalizedEvent, existing?.data ?? null);

        if (data !== null) {
            await storeProjectionData(db, projection, data, existing !== null, id, event.serial);
        } else if (existing !== null) {
            await db.query(`DELETE FROM ${projection.dataTableName} WHERE id = $1;`, [id]);
        } else {
            continue;
        }

        if (projection.history) {
            await trackHistory(db, projection.dataTableName, [{ id, serial: event.serial }]);
        }

        onChange?.({
            projectionName: projection.name,
            id,
            serial: event.serial,
            deleted: data === null,
        });
    }
}

export function entityLockName(projection: Pick<Projection, "dataTableName">, id: string) {
    return `${projection.dataTableName}_${id}`;
}

/** the rows an event changes, always in the same order to prevent deadlocks between lock holders */
export function getAffectedEntities<
    TProjection extends Pick<Projection, "dataTableName" | "upsert" | "delete">,
>(projections: TProjection[], event: EventPayloadOf<Event>) {
    const entities = new Map<string, { projection: TProjection; id: string }>();

    for (const projection of projections) {
        for (const field of [projection.upsert[event.name], projection.delete?.[event.name]]) {
            const id = field ? event.payloadFields[field] : undefined;

            if (typeof id === "string") {
                entities.set(entityLockName(projection, id), { projection, id });
            }
        }
    }

    return [...entities.keys()].sort().map(key => entities.get(key)!);
}

/** the data of a row after an event which affects it, null if the event deletes it */
function nextData(
    projection: Projection,
    id: string,
    event: EventData,
    data: RowData | null
): RowData | null {
    const deleteIdField = projection.delete?.[event.name];

    if (deleteIdField && event.payloadFields[deleteIdField] === id) {
        return null;
    }

    const result = projection.logic(event, data) as Record<string, unknown>;

    // the same shape as if the row had been written and read again
    return {
        id,
        ...Object.fromEntries(
            Object.keys(projection.fields).map(field => [field, result[field] ?? null])
        ),
    } as RowData;
}

/**
 * Applies a batch of events in the order of their serials and writes every changed row only once.
 * Only for tables which nobody else writes to, as no rows are locked.
 */
export async function applyEventsToTables(
    db: PoolClient,
    schema: DeploymentSchema,
    projections: Projection[],
    events: EventData[],
    appliedUpTo: Record<string, number>
) {
    // an invalidation changes the rows as they are at its position in the stream
    let start = 0;

    for (const [index, event] of events.entries()) {
        if (event.name !== INVALIDATION_EVENT_NAME) {
            continue;
        }

        await applySegment(db, schema, projections, events.slice(start, index), appliedUpTo);

        for (const projection of projections) {
            if (event.serial > (appliedUpTo[projection.dataTableName] ?? 0)) {
                const payload = event.payloadFields as unknown as InvalidationPayload;
                await applyInvalidation(db, projection, payload, event.serial);
            }
        }

        start = index + 1;
    }

    await applySegment(db, schema, projections, events.slice(start), appliedUpTo);
}

async function applySegment(
    db: PoolClient,
    schema: DeploymentSchema,
    projections: Projection[],
    events: EventData[],
    appliedUpTo: Record<string, number>
) {
    const normalizedEvents = events
        .map(event => getEventForCurrentConfig(schema, event))
        .filter(event => event !== null);

    for (const projection of projections) {
        const afterSerial = appliedUpTo[projection.dataTableName] ?? 0;
        const changes = normalizedEvents
            .filter(event => event.serial > afterSerial)
            .flatMap(event =>
                getAffectedEntities([projection], event).map(({ id }) => ({ id, event }))
            );

        if (!changes.length) {
            continue;
        }

        const rows = new Map<string, { data: RowData | null; lastSerial: number }>();
        const existing = await db.query(
            `SELECT * FROM ${projection.dataTableName} WHERE id = ANY($1::text[]);`,
            [[...new Set(changes.map(change => change.id))]]
        );

        for (const row of existing.rows) {
            const { data, metadata } = mapRowToProjectionFields(row, projection.fields);
            rows.set(row.id as string, { data, lastSerial: metadata.lastSerial });
        }

        for (const { id, event } of changes) {
            const row = rows.get(id);

            rows.set(id, {
                data: nextData(projection, id, event, row?.data ?? null),
                lastSerial: event.serial,
            });
        }

        await persistRows(db, projection, rows);

        if (projection.history) {
            await trackHistory(
                db,
                projection.dataTableName,
                changes.map(({ id, event }) => ({ id, serial: event.serial }))
            );
        }

        await trackEvents(
            db,
            projection.dataTableName,
            changes
                .filter(({ event }) => hasGdprFields(schema.events, event.name))
                .map(({ id, event }) => ({ id, serial: event.serial }))
        );
    }
}

async function persistRows(
    db: PoolClient,
    projection: Projection,
    rows: Map<string, { data: RowData | null; lastSerial: number }>
) {
    const fieldMap = projection.fields as Record<string, ProjectionField<string>>;
    const fields = Object.keys(fieldMap);
    const columns = ["id", ...fields, "last_serial"];
    const updates = columns.slice(1).map(column => `${column} = excluded.${column}`);
    const deletedIds: string[] = [];
    const upserts: unknown[][] = [];

    for (const [id, { data, lastSerial }] of rows) {
        if (data === null) {
            deletedIds.push(id);
            continue;
        }

        upserts.push([
            id,
            ...fields.map(field => normalizeValueForStorage(fieldMap[field]!, data[field])),
            lastSerial,
        ]);
    }

    if (deletedIds.length) {
        await db.query(`DELETE FROM ${projection.dataTableName} WHERE id = ANY($1::text[]);`, [
            deletedIds,
        ]);
    }

    // postgres allows 65535 parameters per statement
    const rowsPerStatement = Math.floor(65_535 / columns.length);

    for (let start = 0; start < upserts.length; start += rowsPerStatement) {
        const chunk = upserts.slice(start, start + rowsPerStatement);
        const placeholders = chunk.map(
            (_, row) =>
                `(${columns.map((_, column) => `$${row * columns.length + column + 1}`).join(", ")})`
        );

        await db.query(
            `INSERT INTO ${projection.dataTableName} (${columns.join(", ")}) VALUES ${placeholders.join(", ")} ON CONFLICT (id) DO UPDATE SET ${updates.join(", ")};`,
            chunk.flat()
        );
    }
}

export function getEventForCurrentConfig<TSchema extends DeploymentSchema>(
    schema: TSchema,
    event: EventPayloadOf<Event> & { serial?: number }
): EventData | null {
    const eventSchema = schema.events.find(e => e.name === event.name);
    if (!eventSchema) {
        return null;
    }

    const normalizedEventData: EventData["payloadFields"] = {};

    try {
        for (const fieldName in eventSchema.payloadFields) {
            const fieldConfig = eventSchema.payloadFields[fieldName]!;
            const fieldData = event.payloadFields[fieldName];

            normalizedEventData[fieldName] = getNormalizedEventFieldData(fieldConfig, fieldData);
        }

        return {
            name: event.name,
            serial: event.serial ?? 0,
            payloadFields: normalizedEventData,
        };
    } catch {
        return null;
    }
}

function getNormalizedEventFieldData(fieldType: EventField, data: any): any {
    if (typeof fieldType !== "string" && "elementType" in fieldType) {
        if (
            (data === null && fieldType.nullable) ||
            (data === undefined && fieldType.undefinable)
        ) {
            return data;
        }

        if (!Array.isArray(data)) {
            if (fieldType.undefinable) {
                return undefined;
            }

            throw new Error("invalid field data");
        }

        return data.map(el => getNormalizedEventFieldData(fieldType.elementType!, el));
    }

    if (typeof fieldType !== "string" && "data" in fieldType) {
        if (
            (data === null && fieldType.nullable) ||
            (data === undefined && fieldType.undefinable)
        ) {
            return data;
        }

        if (typeof data !== "object") {
            if (fieldType.undefinable) {
                return undefined;
            }

            throw new Error("invalid field data");
        }

        const normalizedData: Record<string, any> = {};

        for (const childFieldName in fieldType.data) {
            const childFieldType = fieldType.data[childFieldName]!;
            const fieldData = data[childFieldName];

            normalizedData[childFieldName] = getNormalizedEventFieldData(childFieldType, fieldData);
        }

        return normalizedData;
    }

    if (typeof fieldType !== "string") {
        throw new Error("invalid field data");
    }

    const typeParts = fieldType.split("|");
    const baseType = typeParts[0];
    const nullable = typeParts.includes("Null");
    const undefinable = typeParts.includes("Undefined");

    if ((data === null && nullable) || (data === undefined && undefinable)) {
        return data;
    }

    switch (baseType) {
        case "String":
        case "ID":
            if (typeof data !== "string") {
                throw new Error("invalid field data");
            }

            return data;
        case "Float":
        case "Int":
            if (typeof data !== "number") {
                throw new Error("invalid field data");
            }

            return data;
        case "Boolean":
            if (typeof data !== "boolean") {
                throw new Error("invalid field data");
            }

            return data;
        default:
            throw new Error("invalid field data");
    }
}

async function storeProjectionData<
    TSchema extends DeploymentSchema,
    TProjectionName extends TSchema["projections"][number]["name"],
    TProjection extends ProjectionByName<TSchema, TProjectionName>,
>(
    db: PoolClient,
    projection: TProjection,
    data: ProjectionPayload<TProjection["fields"]>,
    update: boolean,
    id: string,
    lastSerial?: number
) {
    const fieldMap = projection.fields as Record<string, ProjectionField<string>>;
    const fields = Object.keys(fieldMap);
    const values = fields.map(field => normalizeValueForStorage(fieldMap[field]!, data[field]));

    if (update) {
        const setParts = fields.map((field, index) => `${field} = $${index + 1}`);
        const params = [...values];

        if (lastSerial !== undefined) {
            setParts.push(`last_serial = $${setParts.length + 1}`);
            params.push(lastSerial);
        }

        const setClause = setParts.join(", ");

        await db.query(
            `UPDATE ${projection.dataTableName} SET ${setClause} WHERE id = $${params.length + 1};`,
            [...params, id]
        );
    } else {
        const fieldNames = ["id", ...fields];
        const insertValues = [id, ...values];

        if (lastSerial !== undefined) {
            fieldNames.push("last_serial");
            insertValues.push(lastSerial);
        }

        const placeholders = fieldNames.map((_, index) => `$${index + 1}`).join(", ");

        await db.query(
            `INSERT INTO ${projection.dataTableName} (${fieldNames.join(", ")}) VALUES (${placeholders});`,
            insertValues
        );
    }
}

const normalizeValueForStorage = (fieldType: ProjectionField<string>, value: unknown) => {
    if (value === null || value === undefined || !isJsonbBackedField(fieldType)) {
        return value;
    }

    return JSON.stringify(value);
};
