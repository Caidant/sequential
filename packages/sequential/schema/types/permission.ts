import type { ProjectionField } from "./projection";

/** a caller has a permission if it has at least one of its scopes */
export type Scopes = readonly string[];

/** who reads or publishes */
export type Caller = (
    { superuser: true; scopes?: Scopes } | { superuser?: false; scopes: Scopes }
) & {
    /** the claims of the JWT, which `restrict` of a projection compares its rows with */
    claims?: Readonly<Record<string, unknown>>;
};

export type FieldPermissions = {
    read?: Scopes;
};

/**
 * Limits the rows of a projection to the ones whose `matchesField` matches the claim of the caller's JWT.
 * Each side can be a single value or an array: a scalar field is equal to the claim (or to one of its
 * values), an array field contains at least one of the values of the claim.
 */
export type ClaimRestriction<FieldName extends string = string> = {
    /** path in the claims, e.g. "orgId" or "company.ids" */
    claim: string;
    /** the field of the projection (or "id"), a scalar, a reference or an array of them */
    matchesField: FieldName;
};

export type ProjectionPermissions = {
    read?: Scopes;
    /** who may invalidate the personal data of a row */
    invalidate?: Scopes;
    /** all restrictions have to match, superusers are not restricted. A missing claim matches no row */
    restrict?: readonly ClaimRestriction[];
    /** by field path, e.g. "title" or "address.street", replaces the permissions of the projection */
    fields?: Readonly<Record<string, FieldPermissions>>;
};

export type EventPermissions = {
    publish?: Scopes;
    /** who may read the event in the history of a row, see `getEvents` */
    read?: Scopes;
};

export type QueryPermissions<ResultColumns extends string = string> = {
    /** without scopes only superusers can run the query */
    read?: Scopes;
    /**
     * Limits the rows to the ones whose `matchesField`, a column of `result`, matches the claim of
     * the caller's JWT, as for projections. Superusers are not restricted.
     */
    restrict?: readonly ClaimRestriction<ResultColumns>[];
    /**
     * Everyone with a `read` scope may see all rows, although a projection which the query reads has
     * a `restrict`. Deploying rejects such a query with neither this nor its own `restrict`.
     */
    unrestricted?: true;
    /**
     * Fields with own permissions, as "projection.field" or "projection.field.nested", which the
     * query may use although not every one of its `read` scopes may read them, e.g. for an average.
     * Deploying rejects a query which uses such a field without it.
     */
    exposedFields?: readonly string[];
};

// limits the recursion, which would not end for fields of which only the general type is known
type PathDepth = [never, 0, 1, 2, 3, 4];

type NestedFieldPath<F, D extends number> = F extends {
    data: infer Data extends Record<string, unknown>;
}
    ? FieldPath<Data, PathDepth[D]>
    : F extends { elementType: infer E }
      ? NestedFieldPath<E, D>
      : never;

/** the paths of all fields, also of the ones inside of objects and arrays */
export type FieldPath<Fields, D extends number = 5> = [D] extends [never]
    ? never
    : string extends keyof Fields
      ? string
      : {
            [K in keyof Fields & string]: K | `${K}.${NestedFieldPath<Fields[K], D>}`;
        }[keyof Fields & string];

type ChildFields<F> = F extends { data: infer Data }
    ? Data
    : F extends { elementType: infer E }
      ? ChildFields<E>
      : never;

/** follows the path instead of listing all of them, which the compiler cannot do while inferring */
type IsFieldPath<Fields, Path> = Path extends `${infer Head}.${infer Rest}`
    ? Head extends keyof Fields
        ? IsFieldPath<ChildFields<Fields[Head]>, Rest>
        : false
    : Path extends keyof Fields
      ? true
      : false;

type CheckedFieldPermissions<Overrides, Fields> = string extends keyof Overrides
    ? Overrides // not known, e.g. for any
    : {
          [Path in keyof Overrides]: Path extends "id"
              ? never
              : IsFieldPath<Fields, Path> extends true
                ? {
                      [A in keyof Overrides[Path]]: A extends keyof FieldPermissions
                          ? Overrides[Path][A]
                          : never;
                  }
                : never;
      };

/** turns everything which makes no sense into never, so that it is a type error */
export type CheckedPermissions<P, Fields extends Record<string, ProjectionField<any>>> = {
    [K in keyof P]: K extends "fields"
        ? CheckedFieldPermissions<P[K], Fields>
        : K extends "read" | "invalidate"
          ? P[K]
          : K extends "restrict"
            ? readonly ClaimRestriction<(keyof Fields & string) | "id">[]
            : never;
};

type FieldOverrides<P> = P extends { fields?: infer F } ? NonNullable<F> : Record<never, never>;

type ReadScopesOf<P> = {
    [K in keyof P]: K extends "read"
        ? NonNullable<P[K]> extends readonly (infer S)[]
            ? S
            : never
        : never;
}[keyof P];

/** the scopes of field permissions which allow to read a row without the ones of the projection */
type AdditionalReadScopes<P> = Exclude<
    {
        [Path in keyof FieldOverrides<P>]: ReadScopesOf<FieldOverrides<P>[Path]>;
    }[keyof FieldOverrides<P>],
    ReadScopesOf<P>
>;

type HasNestedOverride<Paths, Path extends string> = [Extract<Paths, `${Path}.${string}`>] extends [
    never,
]
    ? never
    : Path;

type MissableFieldPaths<P, Fields> = string extends keyof FieldOverrides<P>
    ? never
    : [keyof FieldOverrides<P>] extends [never]
      ? never
      : [AdditionalReadScopes<P>] extends [never]
        ? | (keyof FieldOverrides<P> & string)
          | Extract<
                FieldPath<Fields>,
                `${{
                    [Path in keyof FieldOverrides<P> & string]: HasNestedOverride<
                        keyof FieldOverrides<P>,
                        Path
                    >;
                }[keyof FieldOverrides<P> & string]}.${string}`
            >
        : FieldPath<Fields>;

/** the field paths which can be missing in the result of a read, depending on the caller */
export type OptionalFieldPaths<P, Fields> = Exclude<MissableFieldPaths<P, Fields>, "id">;
