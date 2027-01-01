import type { ProjectionScalar, ScalarValue } from "@/schema/types/base";
import type { EventField, StoredEventGdpr } from "@/schema/types/event";
import type { FileData, FileFieldType } from "@/schema/types/file";
import type {
    EventPermissions,
    OptionalFieldPaths,
    ProjectionPermissions,
    QueryPermissions,
} from "@/schema/types/permission";
import type {
    EventHandler,
    IndexDefinition,
    ProjectionField,
    ProjectionFieldValue,
    ProjectionLogic,
    Reference,
} from "@/schema/types/projection";

export interface Event {
    name: string;
    payloadFields: Record<string, EventField>;
    permissions?: EventPermissions;
    gdpr?: StoredEventGdpr;
}

export interface Projection {
    name: string;
    dataTableName: string;
    fields: Record<string, ProjectionField<string> | undefined> & { id?: never };
    index?: IndexDefinition<string>[];
    upsert: EventHandler<Event>;
    delete?: EventHandler<Event>;
    history?: boolean;
    gdpr?: Readonly<Record<string, unknown>>;
    permissions?: ProjectionPermissions;
    logic: ProjectionLogic<any, any>;
}

export interface StoredProjection extends Omit<Projection, "logic"> {
    logicHash: string;
}

export interface Query {
    name: string;
    projections: string[];
    sql: string;
    params?: Record<string, ProjectionScalar>;
    result?: Record<string, ProjectionScalar>;
    /** the order of the rows, which cursors need. The last column has to be unique */
    sort?: readonly { field: string; direction?: "asc" | "desc" }[];
    permissions?: QueryPermissions;
}

export type DeploymentId = string;

export interface DeploymentSchema {
    events: Event[];
    projections: Projection[];
    /** not stored with a deployment, the queries of the running code are used */
    queries?: Query[];
}

export interface StoredDeploymentSchema {
    events: Event[];
    projections: StoredProjection[];
}

export type EventData = {
    name: string;
};

// query
export type ProjectionByName<
    TSchema extends DeploymentSchema,
    TProjectionName extends TSchema["projections"][number]["name"],
> = Extract<TSchema["projections"][number], { name: TProjectionName }>;

// response types
type ApplyNullable<TField, TValue> = TField extends { nullable: true } ? TValue | null : TValue;

type TopLevelInclude<TInclude extends string> = TInclude extends `${infer Head}.${string}`
    ? Head
    : TInclude;

type SubPaths<
    TInclude extends string,
    TPrefix extends string,
> = TInclude extends `${TPrefix}.${infer Rest}` ? Rest : never;

type ResolveFieldType<TField> = TField extends ProjectionScalar
    ? ScalarValue<TField>
    : TField extends FileFieldType
      ? // null also for "File": the file might have been deleted
        FileData | null
      : TField extends { projection: string }
        ? ApplyNullable<TField, string>
        : TField extends { data: infer TData extends Record<string, any> }
          ? ApplyNullable<
                TField,
                {
                    -readonly [K in Exclude<keyof TData, "id">]: ResolveFieldType<TData[K]>;
                }
            >
          : TField extends { elementType: infer TElement }
            ? ApplyNullable<TField, ResolveFieldType<TElement>[]>
            : never;

type Flatten<T> = { [K in keyof T]: T[K] };

type SubFieldPaths<Paths, K> = K extends string
    ? Paths extends `${K}.${infer Rest}`
        ? Rest
        : never
    : never;

/** makes the fields of these paths optional, also inside of objects and arrays */
type Optionalize<T, Paths extends string> = [Paths] extends [never]
    ? T
    : T extends readonly (infer E)[]
      ? Optionalize<E, Paths>[]
      : T extends object
        ? Flatten<
              {
                  [K in keyof T as K extends Paths ? never : K]: Optionalize<
                      T[K],
                      SubFieldPaths<Paths, K>
                  >;
              } & {
                  [K in keyof T as K extends Paths ? K : never]?: Optionalize<
                      T[K],
                      SubFieldPaths<Paths, K>
                  >;
              }
          >
        : T;

type OptionalPathsOf<TProjection> = TProjection extends {
    fields: infer F;
    permissions?: infer P;
}
    ? Extract<OptionalFieldPaths<NonNullable<P>, F>, string>
    : never;

type ResolveFieldWithInclude<
    TSchema extends DeploymentSchema,
    TField,
    TFieldName extends string,
    TInclude extends string,
    TMetadataMode extends ProjectionMetadataMode,
> =
    TFieldName extends TopLevelInclude<TInclude>
        ? TField extends { projection: infer P extends string }
            ? // 1. Reference field (single or nullable)
              ApplyNullable<
                  TField,
                  MaybeProjectionEnvelope<
                      ResolveReadable<
                          TSchema,
                          ProjectionByName<TSchema, P>,
                          SubPaths<TInclude, TFieldName>,
                          TMetadataMode
                      >,
                      TMetadataMode
                  >
              >
            : TField extends { data: infer TData extends Record<string, any> }
              ? // 2. Nested object containing a reference (e.g. "shipping.address")
                ApplyNullable<
                    TField,
                    {
                        -readonly [K in Exclude<keyof TData, "id">]: ResolveFieldWithInclude<
                            TSchema,
                            TData[K],
                            K & string,
                            SubPaths<TInclude, TFieldName>,
                            TMetadataMode
                        >;
                    }
                >
              : TField extends { elementType: infer TElement }
                ? // 3. Array field (e.g. "tags" -> Tag[] or "items.product" -> { product: Product }[])
                  ApplyNullable<
                      TField,
                      (
                          | ResolveFieldWithInclude<
                                TSchema,
                                TElement,
                                TFieldName,
                                TInclude,
                                TMetadataMode
                            >
                          // an included id of an array can point to nothing
                          | (TElement extends { projection: string } ? null : never)
                      )[]
                  >
                : ResolveFieldType<TField>
        : ResolveFieldType<TField>;

type ResolveWithIncludes<
    TSchema extends DeploymentSchema,
    TFields extends Record<string, any>,
    TInclude extends string = never,
    TMetadataMode extends ProjectionMetadataMode = "none",
> = {
    id: string;
} & {
    -readonly [K in Exclude<keyof TFields, "id">]: ResolveFieldWithInclude<
        TSchema,
        TFields[K],
        K & string,
        TInclude,
        TMetadataMode
    >;
};

type ResolveReadable<
    TSchema extends DeploymentSchema,
    TProjection extends Projection,
    TInclude extends string,
    TMetadataMode extends ProjectionMetadataMode,
> = Optionalize<
    ResolveWithIncludes<TSchema, TProjection["fields"], TInclude, TMetadataMode>,
    OptionalPathsOf<TProjection>
>;

export type ProjectionResultWithIncludes<
    TSchema extends DeploymentSchema,
    TProjection extends Projection,
    TInclude extends string = never,
    TMetadataMode extends ProjectionMetadataMode = "none",
> = TMetadataMode extends "all"
    ? {
          data: ResolveReadable<TSchema, TProjection, TInclude, TMetadataMode>;
          metadata: { lastSerial: number };
      }
    : ResolveReadable<TSchema, TProjection, TInclude, TMetadataMode>;

// metadata types
export type ProjectionMetadataMode = "none" | "all";

type MaybeProjectionEnvelope<
    TData,
    TMetadataMode extends ProjectionMetadataMode,
> = TMetadataMode extends "all"
    ? {
          data: TData;
          metadata: { lastSerial: number };
      }
    : TData;

// include types
type IncludeDepth = 0 | 1 | 2 | 3 | 4 | 5;
type PrevDepth<D extends IncludeDepth> = [never, 0, 1, 2, 3, 4][D];
type IsNever<T> = [T] extends [never] ? true : false;

type ReferenceIncludePaths<
    TSchema extends DeploymentSchema,
    TField,
    TDepth extends IncludeDepth,
> = [TField] extends [undefined]
    ? never
    : [NonNullable<TField>] extends [never]
      ? never
      : NonNullable<TField> extends { projection: infer TProjectionName extends string }
        ? string extends TProjectionName
            ? never
            : | ""
              | ProjectionIncludePath<
                    TSchema,
                    Extract<TSchema["projections"][number], { name: TProjectionName }>["fields"],
                    PrevDepth<TDepth>
                >
        : NonNullable<TField> extends { data: infer TData extends Record<string, unknown> }
          ? ProjectionIncludePath<TSchema, TData, PrevDepth<TDepth>>
          : NonNullable<TField> extends { elementType: infer TElement }
            ? ReferenceIncludePaths<TSchema, TElement, TDepth>
            : never;

type ProjectionIncludePath<
    TSchema extends DeploymentSchema,
    TFields extends Record<string, unknown>,
    TDepth extends IncludeDepth = 3,
> = TDepth extends 0
    ? never
    : string extends Extract<keyof TFields, string>
      ? never
      : {
            [K in Exclude<Extract<keyof TFields, string>, "id">]: ReferenceIncludePaths<
                TSchema,
                TFields[K],
                TDepth
            > extends infer TSubPath
                ? IsNever<TSubPath> extends true
                    ? never
                    : Extract<TSubPath, string> extends ""
                      ? K
                      : K | `${K}.${Exclude<Extract<TSubPath, string>, "">}`
                : never;
        }[Exclude<Extract<keyof TFields, string>, "id">];

export type ProjectionIncludePathsByName<
    TSchema extends DeploymentSchema,
    TProjectionName extends TSchema["projections"][number]["name"],
> =
    ProjectionByName<TSchema, TProjectionName> extends infer P
        ? P extends { fields: infer F extends Record<string, unknown> }
            ? ProjectionIncludePath<TSchema, F>
            : never
        : never;

// filter types
type ScalarFilterCommon<TValue> = {
    eq?: TValue;
    ne?: TValue;
    in?: TValue[];
    notIn?: TValue[];
};

type StringFilter = ScalarFilterCommon<string> & {
    like?: string;
    ilike?: string;
};

type NumberFilter = ScalarFilterCommon<number> & {
    gt?: number;
    gte?: number;
    lt?: number;
    lte?: number;
};

type BooleanFilter = Pick<ScalarFilterCommon<boolean>, "eq" | "ne">;

type NullableScalarFilter = {
    isNull?: true;
    isNotNull?: true;
};

type JsonPrimitive = string | number | boolean | null;

export type JsonValue = JsonPrimitive | { [key: string]: JsonValue } | JsonValue[];

type ScalarFilterForValue<TValue> = TValue extends string
    ? StringFilter
    : TValue extends number
      ? NumberFilter
      : TValue extends boolean
        ? BooleanFilter
        : never;

type JsonFilter = {
    eq?: JsonValue;
    ne?: JsonValue;
    contains?: JsonValue;
    containedBy?: JsonValue;
};

// Helper: adds `isNull` / `isNotNull` ONLY if `null` is part of the field's value type
type WithNullFilter<TFieldType extends ProjectionField<string>, TFilter> =
    null extends ProjectionFieldValue<TFieldType> ? TFilter & NullableScalarFilter : TFilter;

export type ScalarFilterForFieldType<TFieldType extends ProjectionField<string>> = WithNullFilter<
    TFieldType,
    TFieldType extends ProjectionScalar
        ? ScalarFilterForValue<NonNullable<ProjectionFieldValue<TFieldType>>>
        : TFieldType extends FileFieldType | Reference<string>
          ? StringFilter // Note: references are IDs (strings), or keep JsonFilter if stored as JSON
          : JsonFilter
>;
