import type { EventPayloadOf } from "./schema/types/event";
import type { Caller } from "./schema/types/permission";
import type {
    QueryAllArgs,
    QueryNameOf,
    QueryPage,
    QueryPaginatedArgs,
    QueryRowOf,
} from "./schema/types/query";
import type { SequentialConfig } from "./sequential/configTypes";
import type { ApplyEventsCursor } from "./sequential/deploy/applyEvents";
import type { FileUpload } from "./sequential/files/store";
import type {
    AnyInclude,
    NameOf,
    Reads,
    RowEventsPage,
    RowEventsParams,
    Schema,
    SchemaOf,
} from "./sequential/readRequest";
import type { SubscriptionContext } from "./sequential/subscription/handler";
import type {
    DeploymentId,
    Event,
    Projection,
    ProjectionMetadataMode,
    Query,
} from "./sequential/types";

export { defineEvent, defineProjection, defineQuery } from "./schema/define";
export type {
    Caller,
    EventPermissions,
    FieldPermissions,
    ProjectionPermissions,
    QueryPermissions,
    Scopes,
} from "./schema/types/permission";
export type { SequentialConfig } from "./sequential/configTypes";
export { PermissionError } from "./sequential/permissions";
export type { FileData } from "./schema/types/file";
export type { FileUpload } from "./sequential/files/store";
export type { FileCleanupResult } from "./sequential/files/cleanup";
export type { ProjectionEntry, ProjectionPage } from "./sequential/data";
export type { RowEventsPage, RowEventsParams } from "./sequential/readRequest";
export type { ApplyEventsCursor } from "./sequential/deploy/applyEvents";
export type { ProjectionChange } from "./sequential/events/notify";
export type { ArchiveResult } from "./sequential/archive/archive";
export type { SchemaStatus } from "./sequential/deploy/status";
export type { DeploymentId } from "./sequential/types";
export type { Schema, SchemaOf, Sequential } from "./sequential/readRequest";
export type { SubscriptionContext } from "./sequential/subscription/handler";

// The implementations are imported dynamically: the module of the using project which calls
// newSequential is also reachable from its workflow, and the workflow sandbox cannot load pg.
export function newSequential<E extends Event[], P extends Projection[], Q extends Query[]>(
    events: E,
    projections: P,
    queries: Q,
    config: SequentialConfig = {}
) {
    const schema = { events, projections, queries };

    /** runs the code with the config of this instance */
    const run = async <Result>(callback: () => Promise<Result>): Promise<Result> => {
        const { withConfig } = await import("./sequential/config");
        return withConfig(config, callback);
    };

    return {
        schema: {
            /**
             * @param applyEvents the "use workflow" function of the using project, see README
             */
            deploy: async (
                eventWebhookUrl: string,
                applyEvents: () => Promise<void>
            ): Promise<DeploymentId> => {
                const { deploy } = await import("./sequential/deploySchema");
                return run(() => deploy(schema, eventWebhookUrl, applyEvents));
            },
            /** to be called from the "use step" function of the using project, see README */
            applyEvents: async (cursor?: ApplyEventsCursor) => {
                const { applyEventsBatch } = await import("./sequential/deploy/applyEvents");
                return run(() => applyEventsBatch(schema, cursor));
            },
            /** how far the schema deployment with the id of the running code is */
            status: async () => {
                const { getSchemaStatus } = await import("./sequential/deploy/status");
                return run(() => getSchemaStatus());
            },
            promote: async (deploymentId: DeploymentId) => {
                const { promote } = await import("./sequential/deploySchema");
                return run(() => promote(deploymentId));
            },
            rollback: async (deploymentId: DeploymentId) => {
                const { rollback } = await import("./sequential/deploySchema");
                return run(() => rollback(deploymentId));
            },
            /**
             * Rolls back the deployments which were not promoted within
             * `deployments.maxAgeHours`. Does nothing without it.
             */
            cleanup: async () => {
                const { cleanup } = await import("./sequential/deploySchema");
                return run(() => cleanup());
            },
            /**
             * Moves the events which are older than `archive.olderThanDays` to S3, in archives of
             * `archive.batchSize` events.
             */
            archive: async () => {
                const { archiveEvents } = await import("./sequential/archive/archive");
                return run(() => archiveEvents(events));
            },
            /**
             * Marks the files which no projection references anymore, and deletes the ones which
             * stayed like that, see `files` of the config.
             */
            cleanupFiles: async () => {
                const { cleanupFiles } = await import("./sequential/files/cleanup");
                return run(() => cleanupFiles(schema));
            },
            /**
             * The generated deploy, promote and rollback routes call these. They need
             * `secrets.deploy` as Bearer token and are answered as JSON.
             */
            handleDeploy: async (request: Request, applyEvents: () => Promise<void>) => {
                const { handleDeploy } = await import("./sequential/deploy/handler");
                return run(() => handleDeploy(schema, request, applyEvents));
            },
            handlePromote: async (request: Request) => {
                const { handlePromote } = await import("./sequential/deploy/handler");
                return run(() => handlePromote(request));
            },
            handleRollback: async (request: Request) => {
                const { handleRollback } = await import("./sequential/deploy/handler");
                return run(() => handleRollback(request));
            },
            /** like the handlers above, but also for GET requests and with `secrets.cron` */
            handleCleanup: async (request: Request) => {
                const { handleCleanup } = await import("./sequential/deploy/handler");
                return run(() => handleCleanup(request));
            },
            handleArchive: async (request: Request) => {
                const { handleArchive } = await import("./sequential/deploy/handler");
                return run(() => handleArchive(schema, request));
            },
            handleFileCleanup: async (request: Request) => {
                const { handleFileCleanup } = await import("./sequential/deploy/handler");
                return run(() => handleFileCleanup(schema, request));
            },
            /** to be served under the url which is passed to deploy */
            handleEventWebhook: async (request: Request) => {
                const { handleEventWebhook } = await import("./sequential/events/webhook");
                return run(() => handleEventWebhook(schema, request));
            },
        },
        /**
         * Fails with a PermissionError unless the caller has one of the publish scopes of the
         * event.
         */
        publishEvent: async (
            tenantId: string,
            caller: Caller,
            event: EventPayloadOf<E[number]>
        ) => {
            const { publishEvent } = await import("./sequential/events/publish");
            return run(() => publishEvent(schema, tenantId, caller, event));
        },
        /**
         * Whether the tenant exists. Publishing creates the tenant, so check this before writing
         * for a tenant id which comes from someone who is not authenticated.
         */
        tenantExists: async (tenantId: string) => {
            const { tenantExists } = await import("./sequential/events/tenant");
            return run(() => tenantExists(tenantId));
        },
        /**
         * Stores a file and returns its id, which is the value of fields of the type "File". The
         * same content is only stored once per tenant. Fails with a PermissionError unless the
         * caller has one of the scopes of `files.permissions.upload`.
         */
        uploadFile: async (tenantId: string, caller: Caller, file: FileUpload) => {
            const { uploadFile } = await import("./sequential/files/store");
            return run(() => uploadFile(tenantId, caller, file));
        },
        /**
         * To be served as a catch-all route: uploads, downloads and embedding of files. Uploads
         * are authenticated like `handleSubscription`, downloads and embeds by their signed url.
         */
        handleFiles: async (
            request: Request,
            options?: {
                resolveContext?: (
                    request: Request
                ) => SubscriptionContext | Promise<SubscriptionContext>;
            }
        ) => {
            const { handleFiles } = await import("./sequential/files/handler");
            return run(() => handleFiles(request, options));
        },
        /**
         * Replaces the personal data of this entry with the configured gdpr fallbacks, in the
         * events and in all entries they have affected. Cannot be undone. Fails with a
         * PermissionError unless the caller has one of the invalidate scopes of the projection.
         */
        invalidate: async (
            tenantId: string,
            caller: Caller,
            projectionName: P[number]["name"],
            id: string
        ) => {
            const { invalidate } = await import("./sequential/gdpr/invalidate");
            return run(() => invalidate(schema, tenantId, caller, projectionName, id));
        },
        /** the entry with this id, or null */
        getById: (async (tenantId, caller, projectionName, id, params) => {
            const { executeRead } = await import("./sequential/readRequest");
            return run(() =>
                executeRead(schema, tenantId, caller, {
                    kind: "byId",
                    projectionName,
                    id,
                    params,
                })
            );
        }) as GetById<{ events: E; projections: P }, [tenantId: string, caller: Caller]>,
        /**
         * One page of the entries which match the filter, ordered by the sort fields and the id.
         * The page is chosen by its number, or relative to the cursor of another page.
         */
        getPaginated: (async (tenantId, caller, projectionName, params) => {
            const { executeRead } = await import("./sequential/readRequest");
            return run(() =>
                executeRead(schema, tenantId, caller, {
                    kind: "paginated",
                    projectionName,
                    params,
                })
            );
        }) as GetPaginated<{ events: E; projections: P }, [tenantId: string, caller: Caller]>,
        /**
         * All entries which match the filter. Use with care: they are all loaded into memory at once.
         * Prefer getPaginated unless the amount of entries is known to stay small.
         */
        getAll: (async (tenantId, caller, projectionName, params) => {
            const { executeRead } = await import("./sequential/readRequest");
            return run(() =>
                executeRead(schema, tenantId, caller, {
                    kind: "all",
                    projectionName,
                    params,
                })
            );
        }) as GetAll<{ events: E; projections: P }, [tenantId: string, caller: Caller]>,
        /**
         * The events which have changed the entry, newest first unless `direction` is "asc", for
         * projections with `history`.
         * Needs the permission to read the entry. Events whose `permissions.read` the caller does
         * not have are left out, so a page can have less than `limit` events: continue with
         * `after: next` until it is null.
         */
        getEvents: async (
            tenantId: string,
            caller: Caller,
            projectionName: P[number]["name"],
            id: string,
            options?: RowEventsParams
        ) => {
            const { getRowEvents } = await import("./sequential/history/read");
            return run(
                () =>
                    getRowEvents(schema, tenantId, caller, projectionName, id, options) as Promise<
                        RowEventsPage<SchemaOf<E, P>>
                    >
            );
        },
        /**
         * All rows of the query, which only callers with a scope of its `permissions.read` may run
         * (superusers always can). The permissions of the projections do not apply.
         */
        queryAll: (async (tenantId, caller, queryName, options) => {
            const { executeQueryAll } = await import("./sequential/query");
            return run(() => executeQueryAll(schema, tenantId, caller, queryName, options?.params));
        }) as QueryAll<Q, [tenantId: string, caller: Caller]>,
        /**
         * One page of the rows of the query, counted after the rows which the claims of the caller
         * do not allow are left out.
         */
        queryPaginated: (async (tenantId, caller, queryName, options) => {
            const { executeQueryPage } = await import("./sequential/query");
            return run(() =>
                executeQueryPage(
                    schema,
                    tenantId,
                    caller,
                    queryName,
                    options?.params,
                    options?.pagination
                )
            );
        }) as QueryPaginated<Q, [tenantId: string, caller: Caller]>,
        /**
         * To be served as a route, which the hooks of "@caidant/sequential/react" connect to.
         * They always show the current result of a read, if redis is configured.
         *
         * The tenant and the caller, whose permissions apply to everything which is sent, come
         * from the JWT of the request, see the README. `resolveContext` replaces that.
         */
        handleSubscription: async (
            request: Request,
            options?: {
                resolveContext?: (
                    request: Request
                ) => SubscriptionContext | Promise<SubscriptionContext>;
            }
        ) => {
            const { handleSubscription } = await import("./sequential/subscription/handler");
            return run(() => handleSubscription(schema, request, options));
        },
        /**
         * Reads and publishes in one transaction. `getById` and `publishEvent` lock their rows,
         * other reads and included rows are not locked. All locks are released when the command
         * ends.
         */
        command: async <Result>(
            tenantId: string,
            caller: Caller,
            logic: (scope: CommandScope<E, P, Q>) => Promise<Result>
        ) => {
            const { command } = await import("./sequential/events/publish");
            return run(() =>
                command(schema, tenantId, caller, scope =>
                    logic(scope as unknown as CommandScope<E, P, Q>)
                )
            );
        },
        /** only for types, the hooks of "@caidant/sequential/react" take the schema from it */
        $schema: undefined as SchemaOf<E, P> | undefined,
        $queries: undefined as Q | undefined,
    };
}

type GetById<S extends Schema, Scope extends unknown[]> = <
    N extends NameOf<S>,
    M extends ProjectionMetadataMode = "none",
    I extends AnyInclude<S> = never,
>(
    ...args: [
        ...scope: Scope,
        projectionName: N,
        id: string,
        params?: Reads<S, N, M, I>["byId"]["params"],
    ]
) => Promise<Reads<S, N, M, I>["byId"]["result"]>;

type GetPaginated<S extends Schema, Scope extends unknown[]> = <
    N extends NameOf<S>,
    M extends ProjectionMetadataMode = "none",
    I extends AnyInclude<S> = never,
>(
    ...args: [...scope: Scope, projectionName: N, params?: Reads<S, N, M, I>["paginated"]["params"]]
) => Promise<Reads<S, N, M, I>["paginated"]["result"]>;

type GetAll<S extends Schema, Scope extends unknown[]> = <
    N extends NameOf<S>,
    M extends ProjectionMetadataMode = "none",
    I extends AnyInclude<S> = never,
>(
    ...args: [...scope: Scope, projectionName: N, params?: Reads<S, N, M, I>["all"]["params"]]
) => Promise<Reads<S, N, M, I>["all"]["result"]>;

type QueryAll<Q extends Query[], Scope extends unknown[]> = <N extends QueryNameOf<Q>>(
    ...args: [...scope: Scope, queryName: N, ...options: QueryAllArgs<Q, N>]
) => Promise<QueryRowOf<Q, N>[]>;

type QueryPaginated<Q extends Query[], Scope extends unknown[]> = <N extends QueryNameOf<Q>>(
    ...args: [...scope: Scope, queryName: N, ...options: QueryPaginatedArgs<Q, N>]
) => Promise<QueryPage<QueryRowOf<Q, N>>>;

export interface CommandScope<E extends Event[], P extends Projection[], Q extends Query[] = []> {
    publishEvent: (event: EventPayloadOf<E[number]>) => Promise<void>;
    /**
     * Waits until no other command of the tenant holds a lock with this name. It is released when
     * the command ends.
     */
    lock: (name: string) => Promise<void>;
    /** locks the row before reading it, also if it does not exist. Included rows are not locked */
    getById: GetById<SchemaOf<E, P>, []>;
    getPaginated: GetPaginated<SchemaOf<E, P>, []>;
    getAll: GetAll<SchemaOf<E, P>, []>;
    queryAll: QueryAll<Q, []>;
    queryPaginated: QueryPaginated<Q, []>;
}
