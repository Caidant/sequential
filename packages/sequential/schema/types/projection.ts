import type {
    Nullable,
    NullOrUndefinedFieldValue,
    ProjectionScalar,
    Scalar,
    ScalarValue,
} from "./base";
import type { Event, EventPayloadOf } from "./event";
import type { FileFieldType } from "./file";
import type { CheckedPermissions, ProjectionPermissions } from "./permission";

export type ProjectionFieldObject<ProjectionNames extends string> = Nullable & {
    data: {
        [key: string]: ProjectionField<ProjectionNames>;
    };
    elementType?: never;
    projection?: never;
};

export type ProjectionFieldArray<ProjectionNames extends string> = Nullable & {
    data?: never;
    elementType: ProjectionField<ProjectionNames>;
    projection?: never;
};

export type Reference<ProjectionNames extends string> = Nullable & {
    data?: never;
    elementType?: never;
    projection: ProjectionNames;
};

export type ProjectionField<ProjectionNames extends string> =
    | ProjectionScalar
    | FileFieldType
    | ProjectionFieldObject<ProjectionNames>
    | ProjectionFieldArray<ProjectionNames>
    | Reference<ProjectionNames>;

/** the value of a field as it is stored and as `logic` gets it, files are their id */
export type ProjectionFieldValue<F> = F extends Scalar
    ? ScalarValue<F>
    : F extends "File"
      ? string
      : F extends "File|Null"
        ? string | null
        : F extends ProjectionFieldObject<any>
          ? NullOrUndefinedFieldValue<
                F,
                { [K in keyof F["data"]]: ProjectionFieldValue<F["data"][K]> }
            >
          : F extends ProjectionFieldArray<any>
            ? NullOrUndefinedFieldValue<F, ProjectionFieldValue<F["elementType"]>[]>
            : F extends Reference<string>
              ? NullOrUndefinedFieldValue<F, string>
              : never;

export type ProjectionPayload<Fields extends Record<string, ProjectionField<any> | undefined>> = {
    [K in keyof Fields]: ProjectionFieldValue<Fields[K]>;
};

export type EventNamesOf<Events extends Event<string, Record<string, any>>> =
    Events extends Event<infer N, any> ? N : never;

type FieldsForEventName<
    Events extends Event<string, Record<string, any>>,
    Name extends EventNamesOf<Events>,
> = Events extends Event<infer N, infer F> ? (N extends Name ? keyof F : never) : never;

export type EventHandler<Events extends Event<string, Record<string, any>>> = {
    [N in EventNamesOf<Events>]?: FieldsForEventName<Events, N>;
};

type IsIndexableField<F> =
    NonNullable<F> extends Scalar | FileFieldType | Reference<any>
        ? true
        : NonNullable<F> extends ProjectionFieldArray<any>
          ? NonNullable<NonNullable<F>["elementType"]> extends
                Scalar | FileFieldType | Reference<any>
              ? true
              : false
          : false;

type IndexableFieldNames<Fields extends Record<string, ProjectionField<any>>> = {
    [K in keyof Fields & string]: IsIndexableField<Fields[K]> extends true ? K : never;
}[keyof Fields & string];

export type IndexDefinition<FieldName extends string> = FieldName | readonly FieldName[];

export type ProjectionLogic<
    Events extends Event<string, Record<string, any>>,
    Fields extends Record<string, ProjectionField<any>>,
> = (event: Events, currentValue: ProjectionPayload<Fields> | null) => ProjectionPayload<Fields>;

type EventNamesInHandler<H> = H extends object ? keyof H & string : never;

type EventNamesInHandlers<H> = H extends readonly (infer Item)[]
    ? EventNamesInHandler<Item>
    : H extends undefined
      ? never
      : H extends unknown
        ? EventNamesInHandler<H>
        : never;

/** the events `logic` gets: `payloadFields` holds the values, not the definitions of the fields */
type EventsForNames<Events extends Event<string, Record<string, any>>, Names extends string> =
    Events extends Event<infer N, infer F>
        ? N extends Names
            ? EventPayloadOf<Event<N, F>>
            : never
        : never;

export type Projection<
    ProjectionNames extends string,
    DataTableNames extends string,
    Events extends Event<string, Record<string, any>>,
    // references may point to any projection, not only to this one
    F extends Record<string, ProjectionField<string>>,
    U extends EventHandler<Events>,
    D extends EventHandler<Events> | undefined = undefined,
    P extends ProjectionPermissions = ProjectionPermissions,
> = {
    name: ProjectionNames;
    dataTableName: DataTableNames;
    fields: F & { id?: never };
    index?: IndexDefinition<IndexableFieldNames<F>>[];
    upsert: U;
    delete?: D;
    /** keeps which events changed each row, for `getEvents`. Costs a small row per event and row */
    history?: boolean;
    /** the fields which contain personal data, with the value they get on invalidation */
    gdpr?: NoInfer<{ [K in keyof F]?: ProjectionFieldValue<F[K]> }>;
    /** without permissions only superusers have access */
    permissions?: P & NoInfer<CheckedPermissions<P, F>>;
    logic: ProjectionLogic<EventsForNames<Events, EventNamesInHandlers<U | D>>, F>;
};

type FlattenIndexItem<T> = T extends readonly (infer TField)[] ? TField : T;

export type ProjectionIndexedFieldName<
    TProjection extends { index?: readonly IndexDefinition<string>[] },
> = Extract<FlattenIndexItem<NonNullable<TProjection["index"]>[number]>, string>;
