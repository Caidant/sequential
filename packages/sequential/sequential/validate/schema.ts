import type { PoolClient } from "pg";
import type { EventField } from "@/schema/types/event";
import type { ProjectionField } from "@/schema/types/projection";
import { isNullable, isUndefinable } from "@/sequential/schema";
import type {
    DeploymentId,
    DeploymentSchema,
    Event,
    StoredDeploymentSchema,
} from "@/sequential/types";
import { ensureValidGdpr, hasGdprChanged } from "./gdpr";
import { ensureValidPermissions } from "./permissions";
import { isValidPostgresName } from "./postgres";
import { getStoredProjection, hasProjectionChanged } from "./projection";
import { ensureValidQueries } from "./queries";

export async function validateSchema(db: PoolClient, schema: DeploymentSchema) {
    ensureValidReferences(schema);
    ensureValidPermissions(schema);
    ensureValidGdpr(schema);
    ensureValidQueries(schema);

    // a failed deployment has outdated tables, a new deployment must not reuse them
    const failed = await db.query(
        /* sql */ `SELECT id FROM deployment WHERE failed AND NOT superseded;`
    );
    if (failed.rows.length) {
        throw new Error(
            `deployment with id '${failed.rows[0].id}' has missed an event - please rollback it first`
        );
    }

    const currentSchemas = await getCurrentSchemas(db);
    if (currentSchemas.length === 0) {
        return;
    }

    for (const currentSchema of currentSchemas) {
        ensureValidEvents(schema, currentSchema);
        await ensureValidProjections(schema, currentSchema);
    }
}

/** the types cannot know all projections where a single one is defined */
function ensureValidReferences(schema: DeploymentSchema) {
    const names = new Set(schema.projections.map(p => p.name));

    const check = (projectionName: string, fieldName: string, field: ProjectionField<string>) => {
        if (typeof field === "string") {
            return;
        }

        if ("projection" in field) {
            if (!names.has(field.projection!)) {
                throw new Error(
                    `field '${fieldName}' of projection '${projectionName}' references the unknown projection '${field.projection}'`
                );
            }
        } else if ("elementType" in field) {
            check(projectionName, fieldName, field.elementType!);
        } else {
            for (const [name, nested] of Object.entries(field.data)) {
                check(projectionName, `${fieldName}.${name}`, nested!);
            }
        }
    };

    for (const projection of schema.projections) {
        for (const [fieldName, field] of Object.entries(projection.fields)) {
            check(projection.name, fieldName, field!);
        }
    }
}

interface CurrentSchema {
    id: DeploymentId;
    schema: StoredDeploymentSchema;
    promoted: boolean;
}

async function getCurrentSchemas(db: PoolClient) {
    const result = await db.query(
        /* sql */ `SELECT id, schema, promoted FROM deployment WHERE NOT superseded;`
    );

    const schemas: CurrentSchema[] = [];

    for (const row of result.rows) {
        schemas.push({
            id: row.id,
            schema: row.schema,
            promoted: row.promoted,
        } as CurrentSchema);
    }

    return schemas;
}

async function ensureValidProjections(schema: DeploymentSchema, currentSchema: CurrentSchema) {
    for (const projection of schema.projections) {
        if (!isValidPostgresName(projection.dataTableName)) {
            throw new Error(
                `projection '${projection.name}' has uses '${projection.dataTableName}' as data table name - please use a valid name that consists of alphanumeric characters or the '_' character`
            );
        }

        const currentProjection = currentSchema.schema.projections.find(
            p => p.name === projection.name || p.dataTableName === projection.dataTableName
        );

        if (!currentProjection) {
            continue;
        }

        if (hasProjectionChanged(await getStoredProjection(projection), currentProjection)) {
            if (projection.dataTableName === currentProjection.dataTableName) {
                throw new Error(
                    `projection '${projection.name}' has uses '${projection.dataTableName}' as data table name - please update the table name, the projection changed`
                );
            }
        }

        // events are tracked while they are applied, so only a new table knows all of them
        if (
            projection.dataTableName === currentProjection.dataTableName &&
            hasGdprChanged(
                projection,
                schema.events,
                currentProjection,
                currentSchema.schema.events
            )
        ) {
            throw new Error(
                `projection '${projection.name}' has uses '${projection.dataTableName}' as data table name - please update the table name, its gdpr settings or the ones of its events changed`
            );
        }

        for (const field in projection.fields) {
            if (!isValidPostgresName(field)) {
                throw new Error(
                    `projection '${projection.name}' has uses '${field}' as field name - please ensure the field name can be used as a valid postgres column name`
                );
            }
        }
    }
}

function ensureValidEvents(schema: DeploymentSchema, currentSchema: CurrentSchema) {
    for (const event of schema.events) {
        // names need to be shorter than 255 chars
        if (event.name.length > 255) {
            throw new Error(
                `event name '${event.name}' is longer than 255 characters - please use shorter names`
            );
        }

        // event names must be unique
        if (schema.events.filter(e => e.name === event.name).length > 1) {
            throw new Error(
                `event name '${event.name}' is used multiple times - please ensure event names are unique`
            );
        }
    }

    for (const currentEvent of currentSchema.schema.events) {
        const newEvent = schema.events.find(event => event.name === currentEvent.name);

        if (!newEvent) {
            continue;
        }

        for (const fieldName in newEvent.payloadFields) {
            const field = newEvent.payloadFields[fieldName]!;
            const currentField = currentEvent.payloadFields[fieldName];

            ensureNoFieldTypeBreakingChange(fieldName, newEvent, field, currentField);
        }
    }
}

function getFieldBaseType(field: EventField) {
    if (typeof field === "string") {
        return field.split("|")[0]!;
    }

    return field;
}

function ensureNoFieldTypeBreakingChange(
    fieldName: string,
    event: Event,
    field: EventField,
    currentField?: EventField
) {
    if (!currentField) {
        if (!isUndefinable(field)) {
            throw new Error(
                `field '${fieldName}' of event '${event.name}' changed in a non compatible way - please ensure: it is not introduced as a new field which is not able to be undefined`
            );
        }

        return;
    }

    if (!isNullable(field) && isNullable(currentField)) {
        throw new Error(
            `field '${fieldName}' of event '${event.name}' changed in a non compatible way - please ensure: it does not loose nullable`
        );
    }

    if (!isUndefinable(field) && isUndefinable(currentField)) {
        throw new Error(
            `field '${fieldName}' of event '${event.name}' changed in a non compatible way - please ensure: it does not loose its ability to be undefined`
        );
    }

    const fieldBaseType = getFieldBaseType(field);
    const currentFieldBaseType = getFieldBaseType(currentField);

    if (typeof fieldBaseType === "string") {
        if (fieldBaseType !== currentFieldBaseType) {
            throw new Error(
                `field '${fieldName}' of event '${event.name}' changed in a non compatible way - please ensure: it does not change its underlying type`
            );
        }

        return;
    }

    if (typeof currentFieldBaseType === "string") {
        throw new Error(
            `field '${fieldName}' of event '${event.name}' changed in a non compatible way - please ensure: it does not change its underlying type`
        );
    }

    if (fieldBaseType.elementType !== undefined) {
        ensureNoFieldTypeBreakingChange(
            fieldName,
            event,
            fieldBaseType.elementType,
            currentFieldBaseType.elementType
        );
        return;
    }

    if (currentFieldBaseType.elementType) {
        throw new Error(
            `field '${fieldName}' of event '${event.name}' changed in a non compatible way - please ensure: it does not change its underlying type`
        );
    }

    if (!fieldBaseType.data) {
        throw new Error(`field '${fieldName}' of event '${event.name}' has an invalid type`);
    }

    for (const iteratedFieldName in fieldBaseType.data) {
        const field = fieldBaseType.data[iteratedFieldName]!;
        const currentField = currentFieldBaseType.data
            ? currentFieldBaseType.data[iteratedFieldName]
            : undefined;

        ensureNoFieldTypeBreakingChange(
            `${fieldName}.${iteratedFieldName}`,
            event,
            field,
            currentField
        );
    }
}
