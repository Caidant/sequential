import type { EventHandler, IndexDefinition } from "@/schema/types/projection";
import { hashContent } from "@/sequential/hash";
import type { Event, Projection, StoredProjection } from "@/sequential/types";

export async function getStoredProjection(projection: Projection) {
    return {
        ...projection,
        logicHash: await hashContent(projection.logic.toString()),
    } satisfies StoredProjection;
}

export function hasProjectionChanged(
    projection: StoredProjection,
    currentProjection: StoredProjection,
    checkOnlyDataRelevantChanges: boolean = false
) {
    if (
        projection.dataTableName !== currentProjection.dataTableName ||
        projection.logicHash !== currentProjection.logicHash ||
        !!projection.history !== !!currentProjection.history ||
        hasChangedFields(projection.fields, currentProjection.fields) ||
        hasChangedEventHandlers(projection.upsert, currentProjection.upsert) ||
        hasChangedEventHandlers(projection.delete, currentProjection.delete)
    ) {
        return true;
    }

    if (!checkOnlyDataRelevantChanges) {
        if (hasIndexChanged(projection.index ?? [], currentProjection.index ?? [])) {
            return true;
        }
    }

    return false;
}

// the fields are the columns of the table. The stored schema is jsonb, which reorders the keys
function hasChangedFields(fields: Projection["fields"], currentFields: Projection["fields"]) {
    return canonicalJson(fields) !== canonicalJson(currentFields);
}

function canonicalJson(value: unknown) {
    return JSON.stringify(value, (_, nested: unknown) =>
        nested !== null && typeof nested === "object" && !Array.isArray(nested)
            ? Object.fromEntries(
                  Object.entries(nested).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
              )
            : nested
    );
}

function hasIndexChanged(
    index: IndexDefinition<string>[],
    currentIndex: IndexDefinition<string>[]
) {
    if (index.length !== currentIndex.length) {
        return true;
    }

    for (const indexElement of index) {
        const currentElement = currentIndex.find(
            el => JSON.stringify(el) === JSON.stringify(indexElement)
        );

        if (!currentElement) {
            return true;
        }
    }
}

function hasChangedEventHandlers(
    handlers?: EventHandler<Event>,
    currentHandlers?: EventHandler<Event>
) {
    handlers = handlers ? handlers : {};
    currentHandlers = currentHandlers ? currentHandlers : {};

    const handlerKeys = Object.keys(handlers);
    const currentHandlerKeys = Object.keys(currentHandlers);

    if (handlerKeys.length !== currentHandlerKeys.length) {
        return true;
    }

    for (const handlerKey of handlerKeys) {
        const handlerValue = handlers[handlerKey]!;
        const currentHandlerValue = currentHandlers[handlerKey];

        if (handlerValue !== currentHandlerValue) {
            return true;
        }
    }

    return false;
}
