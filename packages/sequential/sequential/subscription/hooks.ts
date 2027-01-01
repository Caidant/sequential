"use client";

import { useEffect, useMemo, useState } from "react";
import type {
    QueryAllArgs,
    QueryNameOf,
    QueryPage,
    QueryPaginatedArgs,
    QueryRowOf,
} from "@/schema/types/query";
import { incompleteFilter } from "@/sequential/filters";
import type {
    AnyInclude,
    NameOf,
    ReadRequest,
    Reads,
    RowEventsPage,
    RowEventsParams,
    Schema,
    Sequential,
} from "@/sequential/readRequest";
import type { ProjectionMetadataMode, Query } from "@/sequential/types";
import { openSubscription, type EventSourceConstructor } from "./client";
import { subscriptionUrl } from "./protocol";

/**
 * The state of a subscription. The data is kept while the connection is lost and comes back,
 * only a subscription which failed for good is an error.
 */
export type SubscriptionState<Data> =
    | { status: "loading"; data?: undefined; error?: undefined }
    | { status: "ready"; data: Data; error?: undefined }
    | { status: "error"; data?: undefined; error: Error };

export interface SequentialReactConfig {
    /** the route which is served by handleSubscription of sequential */
    url: string;
    /** for environments without a global EventSource */
    EventSource?: EventSourceConstructor;
}

/** a subscription of the result which was read last, together with what it was read for */
type Stored = { key: string; state: SubscriptionState<unknown> };

const loading: SubscriptionState<never> = { status: "loading" };

/**
 * Passed instead of the id, or of the params, to not subscribe yet, for example while something
 * the read depends on is unknown. The state is loading meanwhile.
 */
export const skipToken: unique symbol = Symbol("skipToken");
type Skippable<Params> = Params | typeof skipToken;

function useSubscription<Data>(
    config: SequentialReactConfig,
    requested: ReadRequest | null
): SubscriptionState<Data> {
    const problem =
        requested && "projectionName" in requested && incompleteFilter(requested.params);
    const invalid = useMemo<SubscriptionState<never> | null>(
        () => (problem ? { status: "error", error: new Error(problem) } : null),
        [problem]
    );
    const request = problem ? null : requested;
    // The url is the identity of the subscription, new params of the same content are no change.
    const key = request ? subscriptionUrl(config.url, request) : "";
    const [stored, setStored] = useState<Stored>({ key, state: loading });

    useEffect(() => {
        if (!request) {
            return;
        }

        return openSubscription(
            config.url,
            request,
            {
                onSnapshot: data => setStored({ key, state: { status: "ready", data } }),
                onFailure: error => setStored({ key, state: { status: "error", error } }),
            },
            config.EventSource
        );
        // the key contains the url and the request
        // oxlint-disable-next-line react/exhaustive-deps
    }, [key]);

    if (invalid) {
        return invalid;
    }

    // the state of an earlier subscription is not the one of this
    return request && stored.key === key ? (stored.state as SubscriptionState<Data>) : loading;
}

/** The reads of sequential as hooks, which always show the current result. */
export function newSequentialReact<T extends Sequential>(config: SequentialReactConfig) {
    type S = NonNullable<T["$schema"]>;
    type Q = NonNullable<T["$queries"]>;

    return {
        /** the entry with this id, or null */
        useById: ((projectionName: string, id: string | typeof skipToken, params?: object) =>
            useSubscription(
                config,
                id === skipToken ? null : { kind: "byId", projectionName, id, params }
            )) as UseById<S>,
        /** the events which have changed an entry, see getEvents */
        useEvents: ((
            projectionName: string,
            id: string | typeof skipToken,
            params?: RowEventsParams
        ) =>
            useSubscription(
                config,
                id === skipToken ? null : { kind: "events", projectionName, id, params }
            )) as UseEvents<S>,
        /** one page of the entries which match the filter, see getPaginated */
        usePaginated: ((projectionName: string, params?: object | typeof skipToken) =>
            useSubscription(
                config,
                params === skipToken ? null : { kind: "paginated", projectionName, params }
            )) as UsePaginated<S>,
        /** all entries which match the filter, see getAll for the limits */
        useAll: ((projectionName: string, params?: object | typeof skipToken) =>
            useSubscription(
                config,
                params === skipToken ? null : { kind: "all", projectionName, params }
            )) as UseAll<S>,
        /** all rows of a query, see queryAll */
        useQueryAll: ((queryName: string, options?: QueryOptions | typeof skipToken) =>
            useSubscription(
                config,
                options === skipToken
                    ? null
                    : { kind: "queryAll", queryName, params: options?.params }
            )) as UseQueryAll<Q>,
        /** one page of the rows of a query, see queryPaginated */
        useQueryPaginated: ((queryName: string, options?: QueryOptions | typeof skipToken) =>
            useSubscription(
                config,
                options === skipToken
                    ? null
                    : {
                          kind: "queryPaginated",
                          queryName,
                          params: options?.params,
                          pagination: options?.pagination,
                      }
            )) as UseQueryPaginated<Q>,
    };
}

type UseById<S extends Schema> = <
    N extends NameOf<S>,
    M extends ProjectionMetadataMode = "none",
    I extends AnyInclude<S> = never,
>(
    projectionName: N,
    id: Skippable<string>,
    params?: Reads<S, N, M, I>["byId"]["params"]
) => SubscriptionState<Reads<S, N, M, I>["byId"]["result"]>;

type UseEvents<S extends Schema> = <N extends NameOf<S>>(
    projectionName: N,
    id: Skippable<string>,
    params?: RowEventsParams
) => SubscriptionState<RowEventsPage<S>>;

type UsePaginated<S extends Schema> = <
    N extends NameOf<S>,
    M extends ProjectionMetadataMode = "none",
    I extends AnyInclude<S> = never,
>(
    projectionName: N,
    params?: Skippable<Reads<S, N, M, I>["paginated"]["params"]>
) => SubscriptionState<Reads<S, N, M, I>["paginated"]["result"]>;

type UseAll<S extends Schema> = <
    N extends NameOf<S>,
    M extends ProjectionMetadataMode = "none",
    I extends AnyInclude<S> = never,
>(
    projectionName: N,
    params?: Skippable<Reads<S, N, M, I>["all"]["params"]>
) => SubscriptionState<Reads<S, N, M, I>["all"]["result"]>;

type QueryOptions = { params?: object; pagination?: object };

/** the options of a query, which can be skipped, are optional if the query has no params */
type SkippableArgs<Args extends unknown[]> = Args extends [options: infer O]
    ? [options: Skippable<O>]
    : Args extends [options?: infer O]
      ? [options?: Skippable<NonNullable<O>>]
      : never;

type UseQueryAll<Q extends Query[]> = <N extends QueryNameOf<Q>>(
    queryName: N,
    ...options: SkippableArgs<QueryAllArgs<Q, N>>
) => SubscriptionState<QueryRowOf<Q, N>[]>;

type UseQueryPaginated<Q extends Query[]> = <N extends QueryNameOf<Q>>(
    queryName: N,
    ...options: SkippableArgs<QueryPaginatedArgs<Q, N>>
) => SubscriptionState<QueryPage<QueryRowOf<Q, N>>>;
