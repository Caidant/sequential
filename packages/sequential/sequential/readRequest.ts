import type { EventPayloadOf } from "@/schema/types/event";
import type { Caller } from "@/schema/types/permission";
import {
    projectionDataAll,
    projectionDataById,
    projectionDataPage,
    type ProjectionAllQueryParams,
    type ProjectionEntry,
    type ProjectionListQueryParams,
    type ProjectionPage,
    type ProjectionSingleQueryFilters,
} from "./data";
import type { DbOrTenant } from "./db/postgres";
import { getRowEvents } from "./history/read";
import { executeQueryAll, executeQueryPage } from "./query";
import type {
    DeploymentSchema,
    Event,
    Projection,
    ProjectionIncludePathsByName,
    ProjectionMetadataMode,
    Query,
} from "./types";

// The reads exist as functions, as subscriptions and as hooks. What they take and return is
// defined once here, the others only wrap it.

export type SchemaOf<E extends Event[], P extends Projection[]> = { events: E; projections: P };
export type Schema = SchemaOf<Event[], Projection[]>;
/** what newSequential returns */
export type Sequential = { $schema?: Schema; $queries?: Query[] };
export type NameOf<S extends Schema> = S["projections"][number]["name"];

// The constraint of the inferred include paths must not depend on the projection name, which is
// inferred in the same call: typescript would give up and assume that every path is included.
export type AnyInclude<S extends Schema> = ProjectionIncludePathsByName<S, NameOf<S>>;
/** restricts the include paths to the ones of the projection */
export type IncludeOf<S extends Schema, N extends NameOf<S>> = {
    include?: ProjectionIncludePathsByName<S, N> | ProjectionIncludePathsByName<S, N>[];
};

/** the params and the result of every kind of read */
export type Reads<
    S extends Schema,
    N extends NameOf<S>,
    M extends ProjectionMetadataMode,
    I extends AnyInclude<S>,
> = {
    byId: {
        params: ProjectionSingleQueryFilters<S, N, M, I> & IncludeOf<S, N>;
        result: ProjectionEntry<S, N, M, I> | null;
    };
    paginated: {
        params: ProjectionListQueryParams<S, N, M, I> & IncludeOf<S, N>;
        result: ProjectionPage<ProjectionEntry<S, N, M, I>>;
    };
    all: {
        params: ProjectionAllQueryParams<S, N, M, I> & IncludeOf<S, N>;
        result: ProjectionEntry<S, N, M, I>[];
    };
};

/** what `getEvents` and `useEvents` take, see the history of a row */
export type RowEventsParams = {
    /** the `next` of the previous page */
    after?: number;
    limit?: number;
    /** `"desc"` starts with the newest event, which is the default */
    direction?: "asc" | "desc";
};

/** a page of the events of a row, typed by the events of the schema */
export type RowEventsPage<S extends Schema> = {
    events: (EventPayloadOf<S["events"][number]> & { serial: number; createdAt: string | null })[];
    /** `after` of the next page, null for the last one */
    next: number | null;
};

/** one read, as it is sent from the client to subscribe to it */
export type ReadRequest =
    | { kind: "byId"; projectionName: string; id: string; params?: object }
    | { kind: "events"; projectionName: string; id: string; params?: object }
    | { kind: "paginated" | "all"; projectionName: string; params?: object }
    | { kind: "queryAll"; queryName: string; params?: object }
    | { kind: "queryPaginated"; queryName: string; params?: object; pagination?: object };

/** the reads of queries, which are not of a projection */
export const isQueryRead = (
    request: ReadRequest
): request is Extract<ReadRequest, { queryName: string }> =>
    request.kind === "queryAll" || request.kind === "queryPaginated";

export function executeRead(
    schema: DeploymentSchema,
    dbOrTenant: DbOrTenant,
    caller: Caller,
    request: ReadRequest,
    /** for the reads of all rows, which fail with more */
    maxRows?: number
): Promise<unknown> {
    // the params may come from a client, the reads validate them
    if (request.kind === "queryAll") {
        return executeQueryAll(
            schema,
            dbOrTenant,
            caller,
            request.queryName,
            request.params,
            maxRows
        );
    }
    if (request.kind === "queryPaginated") {
        return executeQueryPage(
            schema,
            dbOrTenant,
            caller,
            request.queryName,
            request.params,
            request.pagination
        );
    }

    const params = request.params as never;
    const name = request.projectionName;

    switch (request.kind) {
        case "byId":
            return projectionDataById(schema, dbOrTenant, caller, name, request.id, params);
        case "events":
            return getRowEvents(schema, dbOrTenant, caller, name, request.id, params);
        case "paginated":
            return projectionDataPage(schema, dbOrTenant, caller, name, params);
        case "all":
            return projectionDataAll(schema, dbOrTenant, caller, name, params, maxRows);
    }
}
