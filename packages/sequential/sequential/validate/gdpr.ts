import type { EventField } from "@/schema/types/event";
import type { ProjectionField } from "@/schema/types/projection";
import { INVALIDATION_EVENT_NAME } from "@/sequential/gdpr/tracking";
import type { DeploymentSchema, Event, Projection } from "@/sequential/types";

type GdprProjection = Pick<Projection, "upsert" | "delete" | "gdpr">;

/** the types reject some of this already, but they can be bypassed */
export function ensureValidGdpr(schema: DeploymentSchema) {
    for (const event of schema.events) {
        if (event.name === INVALIDATION_EVENT_NAME) {
            throw new Error(`event name '${event.name}' is reserved by the framework`);
        }

        ensureValidEventFields(schema, event);
    }

    for (const projection of schema.projections) {
        const where = `projection '${projection.name}'`;
        const fields = Object.entries(projection.gdpr ?? {});

        for (const [name, fallback] of fields) {
            if (!Object.hasOwn(projection.fields, name)) {
                throw new Error(`${where} has a gdpr setting for the unknown field '${name}'`);
            }

            if (!isValidValue(projection.fields[name]!, fallback)) {
                throw new Error(
                    `${where} has a gdpr fallback for the field '${name}' which does not match the type of the field`
                );
            }
        }

        const gdprEvent = schema.events.find(
            event => handledEventNames(projection).includes(event.name) && hasGdprFields(event)
        );

        if (gdprEvent && !fields.length) {
            throw new Error(
                `${where} uses the event '${gdprEvent.name}' which has gdpr fields, but has no gdpr setting - please add a fallback for every field which contains personal data`
            );
        }
    }
}

function ensureValidEventFields(schema: DeploymentSchema, event: Event) {
    const where = `event '${event.name}'`;

    for (const [name, setting] of Object.entries(event.gdpr ?? {})) {
        if (!Object.hasOwn(event.payloadFields, name)) {
            throw new Error(`${where} has a gdpr setting for the unknown field '${name}'`);
        }

        const owner = setting!.owner;

        if (!Object.hasOwn(event.payloadFields, owner) || event.payloadFields[owner] !== "ID") {
            throw new Error(
                `${where} has '${owner}' as gdpr owner of the field '${name}' - the owner has to be a field of the type 'ID'`
            );
        }

        if (Object.hasOwn(event.gdpr!, owner)) {
            throw new Error(
                `${where} has '${owner}' as gdpr owner of the field '${name}' - an owner cannot be a gdpr field itself`
            );
        }

        if (!isValidValue(event.payloadFields[name]!, setting!.fallback)) {
            throw new Error(
                `${where} has a gdpr fallback for the field '${name}' which does not match the type of the field`
            );
        }

        // the events of a row are found by its id, without such a row nobody could invalidate them
        const reachable = schema.projections.some(
            projection =>
                projection.upsert[event.name] === owner || projection.delete?.[event.name] === owner
        );

        if (!reachable) {
            throw new Error(
                `${where} has the gdpr field '${name}' owned by '${owner}', but no projection maps the event by '${owner}' - it could never be invalidated`
            );
        }
    }
}

function hasGdprFields(event: Event) {
    return Object.keys(event.gdpr ?? {}).length > 0;
}

function handledEventNames(projection: GdprProjection) {
    return [
        ...new Set([...Object.keys(projection.upsert), ...Object.keys(projection.delete ?? {})]),
    ];
}

function isValidValue(field: EventField | ProjectionField<string>, value: unknown): boolean {
    if (typeof field === "string") {
        const [base, ...modifiers] = field.split("|");

        if (value === null) {
            return modifiers.includes("Null");
        }
        if (value === undefined) {
            return modifiers.includes("Undefined");
        }

        switch (base) {
            case "Int":
                return Number.isSafeInteger(value);
            case "Float":
                return Number.isFinite(value);
            case "Boolean":
                return typeof value === "boolean";
            default:
                return typeof value === "string";
        }
    }

    if (value === null) {
        return !!field.nullable;
    }
    if (value === undefined) {
        return "undefinable" in field && !!field.undefinable;
    }

    if ("projection" in field && field.projection !== undefined) {
        return typeof value === "string";
    }

    if (field.elementType !== undefined) {
        return Array.isArray(value) && value.every(el => isValidValue(field.elementType!, el));
    }

    return (
        typeof value === "object" &&
        !Array.isArray(value) &&
        Object.entries(field.data!).every(([name, child]) =>
            isValidValue(child!, (value as Record<string, unknown>)[name])
        )
    );
}

/** whether the values of a table, or which events have to be tracked for it, are different */
export function hasGdprChanged(
    projection: GdprProjection,
    events: Event[],
    currentProjection: GdprProjection,
    currentEvents: Event[]
) {
    return signature(projection, events) !== signature(currentProjection, currentEvents);
}

function signature(projection: GdprProjection, events: Event[]) {
    const eventSettings = Object.fromEntries(
        events
            .filter(event => handledEventNames(projection).includes(event.name))
            .filter(hasGdprFields)
            .map(event => [event.name, event.gdpr])
    );

    // stored schemas come from JSONB, which does not keep the order of keys
    return JSON.stringify([projection.gdpr ?? {}, eventSettings], (_, value: unknown) =>
        typeof value === "object" && value !== null && !Array.isArray(value)
            ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
            : value
    );
}
