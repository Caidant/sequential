import type { Event, EventField, EventGdpr } from "./types/event";
import type { ProjectionPermissions } from "./types/permission";
import type { EventHandler, Projection, ProjectionField } from "./types/projection";
import type { CteNames, ProjectionNamesOf, Query, QueryColumns } from "./types/query";

export function defineEvent<const E extends Event<string, Record<string, EventField>>>(
    // the second part rejects unknown permissions and gdpr fields, and checks the fallbacks
    event: E & {
        permissions?: Record<
            Exclude<keyof NonNullable<E["permissions"]>, "publish" | "read">,
            never
        >;
        gdpr?: NoInfer<
            EventGdpr<E["payloadFields"]> &
                Record<Exclude<keyof NonNullable<E["gdpr"]>, keyof E["payloadFields"]>, never>
        >;
    }
): E {
    return event;
}

export function defineProjection<
    ProjectionNames extends string,
    DataTableName extends string,
    const Events extends readonly Event<string, Record<string, any>>[],
    const F extends Record<string, ProjectionField<string>>,
    const U extends EventHandler<Events[number]>,
    const D extends EventHandler<Events[number]> | undefined = undefined,
    const P extends ProjectionPermissions = Record<never, never>,
>(_: Events, projection: Projection<ProjectionNames, DataTableName, Events[number], F, U, D, P>) {
    return projection;
}

export function defineQuery<
    QueryNames extends string,
    const Projections extends readonly Projection<any, any, any, any, any, any>[],
    const SelectedNames extends ProjectionNamesOf<Projections>,
    const SQL extends string,
    const Params extends QueryColumns | undefined = undefined,
    const Result extends QueryColumns | undefined = undefined,
>(
    _: Projections,
    query: Query<QueryNames, Projections, SelectedNames, CteNames<SQL>, SQL, Params, Result>
) {
    return query;
}
