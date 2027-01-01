import type {
    Caller,
    ClaimRestriction,
    FieldPermissions,
    ProjectionPermissions,
    Scopes,
} from "@/schema/types/permission";
import type { ProjectionField } from "@/schema/types/projection";
import type { IncludeTree } from "./includes";
import type { Event, Projection, Query } from "./types";

export class PermissionError extends Error {
    override name = "PermissionError";
}

/** used by the framework itself, for what is not requested by a caller */
export const SYSTEM: Caller = { superuser: true };

/**
 * The permissions which apply to a field: its own ones, otherwise the ones of the closest parent
 * field which has some, otherwise the ones of the projection.
 */
function permissionsOf(
    projection: Projection,
    path?: string
): ProjectionPermissions | FieldPermissions {
    const overrides = projection.permissions?.fields ?? {};

    for (const parts = path?.split(".") ?? []; parts.length; parts.pop()) {
        const key = parts.join(".");

        if (Object.hasOwn(overrides, key)) {
            return overrides[key]!;
        }
    }

    return projection.permissions ?? {};
}

function grants(caller: Caller, scopes: Scopes | undefined) {
    return caller.superuser === true || !!scopes?.some(scope => caller.scopes.includes(scope));
}

/** whether the row, or the field with this path, can be read */
export function canRead(caller: Caller, projection: Projection, path?: string) {
    return grants(caller, permissionsOf(projection, path).read);
}

export function assertCanPublish(caller: Caller, event: Event) {
    if (!grants(caller, event.permissions?.publish)) {
        throw new PermissionError(`not allowed to publish event '${event.name}'`);
    }
}

/** without a `read` scope of the event only superusers can read it */
export function canReadEvent(caller: Caller, event: Event | undefined) {
    return grants(caller, event?.permissions?.read);
}

export function assertCanInvalidate(caller: Caller, projection: Projection) {
    if (!grants(caller, projection.permissions?.invalidate)) {
        throw new PermissionError(
            `not allowed to invalidate data of projection '${projection.name}'`
        );
    }
}

/** the rows of a query are not limited by the permissions of the projections, only the query is */
export function assertCanRunQuery(caller: Caller, query: Query) {
    if (!grants(caller, query.permissions?.read)) {
        throw new PermissionError(`not allowed to run query '${query.name}'`);
    }
}

function overridesBelow(projection: Projection, path: string) {
    return Object.keys(projection.permissions?.fields ?? {}).filter(key =>
        key.startsWith(`${path}.`)
    );
}

export function hasFieldPermissionsBelow(projection: Projection, path: string) {
    return overridesBelow(projection, path).length > 0;
}

/** at least a part of the field can be read */
function canReadPartOf(caller: Caller, projection: Projection, path: string) {
    return [path, ...overridesBelow(projection, path)].some(p => canRead(caller, projection, p));
}

/** for filters and sorting, which would tell something about hidden parts of the value */
export function assertCanReadField(caller: Caller, projection: Projection, path: string) {
    const allowed = [path, ...overridesBelow(projection, path)].every(p =>
        canRead(caller, projection, p)
    );

    if (!allowed) {
        throw new PermissionError(
            `not allowed to filter or sort by field '${path}' of projection '${projection.name}'`
        );
    }
}

/** rows can be read with the permission of the projection or of at least one of its fields */
export function assertCanReadRows(caller: Caller, projection: Projection) {
    const fields = Object.values(projection.permissions?.fields ?? {});

    if (!canRead(caller, projection) && !fields.some(({ read }) => grants(caller, read))) {
        throw new PermissionError(`not allowed to read projection '${projection.name}'`);
    }
}

/** every reference of an include path has to be readable, and the projection it points to */
export function assertCanInclude(
    caller: Caller,
    projections: Projection[],
    projection: Projection,
    includePath: string
) {
    let current = projection;
    let fields: Record<string, ProjectionField<string> | undefined> = projection.fields;
    let path = "";

    for (const segment of includePath.split(".")) {
        let field = fields[segment];

        while (field && typeof field !== "string" && "elementType" in field) {
            field = field.elementType;
        }

        if (!field || typeof field === "string") {
            return;
        }

        path = path ? `${path}.${segment}` : segment;

        if (!canReadPartOf(caller, current, path)) {
            throw new PermissionError(
                `not allowed to include field '${path}' of projection '${current.name}'`
            );
        }

        if ("projection" in field) {
            const name = field.projection;
            current = projections.find(p => p.name === name)!;
            assertCanReadRows(caller, current);
            fields = current.fields;
            path = "";
        } else {
            fields = field.data!;
        }
    }
}

/** the row without everything the caller is not allowed to read */
export function readableData(
    caller: Caller,
    projection: Projection,
    data: Record<string, unknown>
): Record<string, unknown> {
    if (caller.superuser === true) {
        return data;
    }

    return {
        id: data.id,
        ...readableFields(caller, projection, projection.fields, data, ""),
    };
}

function readableFields(
    caller: Caller,
    projection: Projection,
    fields: Record<string, ProjectionField<string> | undefined>,
    data: Record<string, unknown>,
    prefix: string
) {
    const result: Record<string, unknown> = {};

    for (const [name, field] of Object.entries(fields)) {
        const path = `${prefix}${name}`;

        if (data[name] !== undefined && canReadPartOf(caller, projection, path)) {
            result[name] = readableValue(caller, projection, field!, data[name], path);
        }
    }

    return result;
}

function readableValue(
    caller: Caller,
    projection: Projection,
    field: ProjectionField<string>,
    value: unknown,
    path: string
): unknown {
    // without permissions of its own for any part, the whole value is readable
    if (!hasFieldPermissionsBelow(projection, path)) {
        return value;
    }

    if (value === null || typeof field === "string" || "projection" in field) {
        return value;
    }

    if ("elementType" in field) {
        return (value as unknown[]).map(element =>
            readableValue(caller, projection, field.elementType!, element, path)
        );
    }

    return readableFields(
        caller,
        projection,
        field.data!,
        value as Record<string, unknown>,
        `${path}.`
    );
}

type RestrictedKind = { scalar: string; array: boolean };

/** the scalar type of a restricted field, and whether the field is an array of it */
function restrictedKind(projection: Projection, field: string): RestrictedKind | undefined {
    if (field === "id") {
        return { scalar: "ID", array: false };
    }

    let type = Object.hasOwn(projection.fields, field) ? projection.fields[field] : undefined;
    let array = false;

    if (type && typeof type !== "string" && "elementType" in type) {
        array = true;
        type = type.elementType;
    }

    if (typeof type === "string") {
        return { scalar: type.split("|")[0]!, array };
    }

    return type && "projection" in type ? { scalar: "ID", array } : undefined;
}

const SQL_ARRAY_TYPES: Record<string, string> = {
    ID: "varchar",
    String: "text",
    Int: "bigint",
    Float: "numeric",
    Boolean: "boolean",
};

const JS_TYPES: Record<string, string> = {
    ID: "string",
    String: "string",
    Int: "number",
    Float: "number",
    Boolean: "boolean",
};

/** the values of a claim path, a single value or an array. Others than scalars are ignored */
export function claimValues(caller: Caller, path: string): unknown[] {
    let value: unknown = caller.claims;

    for (const key of path.split(".")) {
        if (typeof value !== "object" || value === null || Array.isArray(value)) {
            return [];
        }

        value = Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
    }

    return (Array.isArray(value) ? value : [value]).filter(
        v => typeof v === "string" || typeof v === "boolean" || Number.isFinite(v)
    );
}

export function restrictionsOf(
    caller: Caller,
    projection: Projection
): readonly ClaimRestriction[] {
    return caller.superuser === true ? [] : (projection.permissions?.restrict ?? []);
}

/**
 * The conditions which limit a query of the table `alias` of the projection to the rows the caller
 * may access, with the values for their placeholders, which start at `firstPlaceholder`.
 * Values of the claim which do not have the type of the field match nothing.
 */
export function restrictionClauses(
    caller: Caller,
    projection: Projection,
    firstPlaceholder: number,
    alias = "t"
) {
    return claimClauses(
        caller,
        restrictionsOf(caller, projection),
        field => restrictedKind(projection, field),
        `projection '${projection.name}'`,
        firstPlaceholder,
        alias
    );
}

export function queryRestrictionsOf(caller: Caller, query: Query): readonly ClaimRestriction[] {
    return caller.superuser === true ? [] : (query.permissions?.restrict ?? []);
}

/** the same for the rows of a query, whose restrictions refer to the columns of its `result` */
export function queryRestrictionClauses(
    caller: Caller,
    query: Query,
    firstPlaceholder: number,
    alias: string
) {
    return claimClauses(
        caller,
        queryRestrictionsOf(caller, query),
        field => {
            const type = Object.hasOwn(query.result ?? {}, field)
                ? query.result![field]
                : undefined;

            return type ? { scalar: type.split("|")[0]!, array: false } : undefined;
        },
        `query '${query.name}'`,
        firstPlaceholder,
        alias
    );
}

function claimClauses(
    caller: Caller,
    restrictions: readonly ClaimRestriction[],
    kindOf: (field: string) => RestrictedKind | undefined,
    owner: string,
    firstPlaceholder: number,
    alias: string
): { clauses: string[]; values: unknown[] } {
    const clauses: string[] = [];
    const values: unknown[] = [];

    for (const { claim, matchesField: field } of restrictions) {
        const kind = kindOf(field);

        if (!kind) {
            throw new Error(`${owner} is restricted by an unknown field '${field}'`);
        }

        const allowed = claimValues(caller, claim).filter(v => typeof v === JS_TYPES[kind.scalar]);

        if (!allowed.length) {
            clauses.push("FALSE");
            continue;
        }

        const placeholder = `$${firstPlaceholder + values.length}`;

        if (kind.array) {
            // [v] is contained in the array if v is one of its elements
            values.push(allowed.map(v => JSON.stringify([v])));
            clauses.push(`${alias}.${field} @> ANY(${placeholder}::jsonb[])`);
        } else {
            values.push(allowed);
            clauses.push(
                `${alias}.${field} = ANY(${placeholder}::${SQL_ARRAY_TYPES[kind.scalar]}[])`
            );
        }
    }

    return { clauses, values };
}

/** why a record cannot be read, for errors */
export function describeRestrictions(caller: Caller, projection: Projection) {
    return restrictionsOf(caller, projection)
        .map(
            ({ claim, matchesField: field }) => `field '${field}' has to match the claim '${claim}'`
        )
        .join(", ");
}

interface RequiredReference {
    /** the SQL expression of the id, from a column or from inside of a JSONB object */
    id: (alias: string) => string;
    projection: string;
    /** the include paths below the reference */
    includes: IncludeTree;
}

/**
 * The included references which every record has to have: not nullable, and not inside of an array.
 * Also the ones inside of objects, whose ids are part of a JSONB column.
 */
function requiredReferences(
    fields: Record<string, ProjectionField<string> | undefined>,
    includes: IncludeTree,
    objectPath: string[] = []
): RequiredReference[] {
    const result: RequiredReference[] = [];

    for (const [name, children] of includes) {
        const field = Object.hasOwn(fields, name) ? fields[name] : undefined;

        if (!field || typeof field === "string" || "elementType" in field) {
            continue;
        }

        const path = [...objectPath, name];

        if ("projection" in field) {
            if (!field.nullable) {
                result.push({
                    id: alias =>
                        path.length === 1
                            ? `${alias}.${name}`
                            : `${alias}.${path[0]} #>> '{${path.slice(1).join(",")}}'`,
                    projection: field.projection!,
                    includes: children,
                });
            }
        } else {
            result.push(...requiredReferences(field.data!, children, path));
        }
    }

    return result;
}

/**
 * The conditions for a query of the table `t` of the projection which limit it to the rows the
 * caller may access: the restrictions by claims, and no included required reference to a record the
 * caller may not access, as the row could not be returned complete. Done by the database, so
 * that counts and pages fit. A reference to a record which does not exist does not exclude the row.
 *
 * The placeholders of the values start at `firstPlaceholder`.
 */
export function accessClauses(
    caller: Caller,
    projections: Projection[],
    projection: Projection,
    includes: IncludeTree,
    firstPlaceholder: number
): { clauses: string[]; values: unknown[] } {
    const values: unknown[] = [];

    const accessible = (
        projection: Projection,
        alias: string,
        includes: IncludeTree,
        depth: number
    ): string[] => {
        const restriction = restrictionClauses(
            caller,
            projection,
            firstPlaceholder + values.length,
            alias
        );
        values.push(...restriction.values);
        const clauses = [...restriction.clauses];

        for (const reference of requiredReferences(projection.fields, includes)) {
            const target = projections.find(p => p.name === reference.projection)!;
            const targetAlias = `r${depth + 1}`;
            const inner = accessible(target, targetAlias, reference.includes, depth + 1);

            if (inner.length) {
                // IS NOT TRUE, as the conditions are null for a null in the restricted field
                clauses.push(
                    `NOT EXISTS (SELECT 1 FROM ${target.dataTableName} ${targetAlias} WHERE ${targetAlias}.id = ${reference.id(alias)} AND (${inner.join(" AND ")}) IS NOT TRUE)`
                );
            }
        }

        return clauses;
    };

    return { clauses: accessible(projection, "t", includes, 0), values };
}
