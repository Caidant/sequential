import type { PoolClient } from "pg";
import type { ProjectionField, Reference } from "@/schema/types/projection";
import { PermissionError } from "./permissions";
import { isNullable } from "./schema";
import type { Projection } from "./types";

/** the include paths as a tree of field names, fields behind a reference are below its node */
export type IncludeTree = Map<string, IncludeTree>;

/**
 * A required reference points to a record which the caller may not access. Reads exclude such
 * rows in the database, so it only happens if the data changed meanwhile. A record included
 * through an optional reference or an array is replaced by null instead.
 */
class HiddenReferenceError extends PermissionError {}

export function buildIncludeTree(includePaths: string[]): IncludeTree {
    const tree: IncludeTree = new Map();

    for (const path of includePaths) {
        let node = tree;

        for (const name of path.split(".")) {
            const child: IncludeTree = node.get(name) ?? new Map();
            node.set(name, child);
            node = child;
        }
    }

    return tree;
}

type Data = Record<string, unknown>;

interface StoredRecord {
    data: Data;
    metadata: { lastSerial: number };
}

export interface RecordMapper {
    /** conditions on the table `t` which limit it to what the caller may access, from $next on */
    restrict: (projection: Projection, next: number) => { clauses: string[]; values: unknown[] };
    /** the restrictions of the caller, for errors */
    describeRestrictions: (projection: Projection) => string;
    /** the fields of a row, with references still being ids */
    read: (projection: Projection, row: Data) => StoredRecord;
    /** what the caller gets for a record */
    present: (projection: Projection, record: StoredRecord) => unknown;
}

type ReplaceReference = (
    reference: Reference<string>,
    id: string | null,
    includes: IncludeTree,
    path: string,
    inArray: boolean
) => unknown;

function isReference(fieldType: ProjectionField<string>): fieldType is Reference<string> {
    return typeof fieldType !== "string" && "projection" in fieldType;
}

/** follows the include tree through a stored value and replaces every reference it leads to */
function replaceReferences(
    value: unknown,
    fieldType: ProjectionField<string>,
    includes: IncludeTree,
    replace: ReplaceReference,
    path: string,
    inArray = false
): unknown {
    if (isReference(fieldType)) {
        const id = value === null || value === undefined ? null : String(value as string);

        return replace(fieldType, id, includes, path, inArray);
    }

    // also an empty nullable object or array
    if (typeof fieldType === "string" || value === null || value === undefined) {
        return value;
    }

    if ("elementType" in fieldType) {
        return (value as unknown[]).map(element =>
            replaceReferences(element, fieldType.elementType!, includes, replace, path, true)
        );
    }

    return replaceInFields(value as Data, fieldType.data!, includes, replace, path);
}

/** like replaceReferences, for the values of a record or of an object */
function replaceInFields(
    values: Data,
    fields: Projection["fields"] | Record<string, ProjectionField<string>>,
    includes: IncludeTree,
    replace: ReplaceReference,
    path = ""
): Data {
    const result = { ...values };

    for (const [name, children] of includes) {
        if (Object.hasOwn(fields, name) && Object.hasOwn(result, name)) {
            result[name] = replaceReferences(
                result[name],
                fields[name]!,
                children,
                replace,
                path ? `${path}.${name}` : name
            );
        }
    }

    return result;
}

/**
 * Loads all records which the include paths lead to from these ones, level by level with one lookup
 * by id per projection, so that each record is only read once however often it is referenced.
 * Returns a function which puts them in place of the references of one of the given records.
 */
export async function loadIncludes(
    db: PoolClient,
    projections: Projection[],
    projection: Projection,
    records: Data[],
    includes: IncludeTree,
    mapper: RecordMapper
): Promise<(data: Data) => Data> {
    if (!includes.size) {
        return data => data;
    }

    const projectionByName = (name: string) => projections.find(p => p.name === name)!;
    /** by projection name and id */
    const loaded = new Map<string, Map<string, StoredRecord>>();
    /** by projection name, the ids which exist but which the caller may not access */
    const restricted = new Map<string, Set<string>>();
    /** the ids whose own references were already followed for a node of the tree */
    const followed = new Map<IncludeTree, Set<string>>();
    let pending = records.map(data => ({ data, fields: projection.fields, includes }));

    while (pending.length) {
        const references: {
            projection: string;
            id: string;
            includes: IncludeTree;
            required: boolean;
        }[] = [];
        const missing = new Map<string, Set<string>>();

        for (const { data, fields, includes } of pending) {
            replaceInFields(data, fields, includes, (reference, id, children, _, inArray) => {
                if (id === null) {
                    return id;
                }

                const name = reference.projection;
                references.push({
                    projection: name,
                    id,
                    includes: children,
                    required: !inArray && !isNullable(reference),
                });

                if (!loaded.get(name)?.has(id)) {
                    missing.set(name, (missing.get(name) ?? new Set()).add(id));
                }

                return id;
            });
        }

        // one after another, they share the connection of the transaction
        for (const [name, ids] of missing) {
            const target = projectionByName(name);
            const found = loaded.get(name) ?? new Map<string, StoredRecord>();
            const restriction = mapper.restrict(target, 2);
            const result = await db.query(
                `SELECT * FROM ${target.dataTableName} t WHERE ${["t.id = ANY($1::varchar[])", ...restriction.clauses].join(" AND ")}`,
                [[...ids], ...restriction.values]
            );

            for (const row of result.rows) {
                found.set(row.id, mapper.read(target, row));
            }

            loaded.set(name, found);

            // only for what is required, to tell a restricted record from one which does not exist
            const hidden = new Set(
                references
                    .filter(r => r.projection === name && r.required && ids.has(r.id))
                    .map(r => r.id)
                    .filter(id => !found.has(id))
            );

            if (restriction.clauses.length && hidden.size) {
                const existing = await db.query(
                    `SELECT id FROM ${target.dataTableName} WHERE id = ANY($1::varchar[])`,
                    [[...hidden]]
                );
                const set = restricted.get(name) ?? new Set<string>();

                for (const { id } of existing.rows) {
                    restricted.set(name, set.add(id));
                }
            }
        }

        pending = [];

        for (const reference of references) {
            const record = loaded.get(reference.projection)?.get(reference.id);
            const done = followed.get(reference.includes) ?? new Set<string>();

            if (record && reference.includes.size && !done.has(reference.id)) {
                followed.set(reference.includes, done.add(reference.id));
                pending.push({
                    data: record.data,
                    fields: projectionByName(reference.projection).fields,
                    includes: reference.includes,
                });
            }
        }
    }

    /** a record looks the same everywhere below the same node, so it is only built once */
    const entries = new Map<IncludeTree, Map<string, unknown>>();

    const resolve = (data: Data, fields: Projection["fields"], includes: IncludeTree): Data =>
        replaceInFields(data, fields, includes, (reference, id, children, path, inArray) => {
            const record = id === null ? undefined : loaded.get(reference.projection)?.get(id);

            if (!record) {
                // arrays keep their length and order
                if (!inArray && !isNullable(reference)) {
                    if (id !== null && restricted.get(reference.projection)?.has(id)) {
                        const target = projectionByName(reference.projection);

                        throw new HiddenReferenceError(
                            `required reference field '${path}' points to record '${id}' of projection '${target.name}', which the caller may not access: ${mapper.describeRestrictions(target)}`
                        );
                    }

                    throw new Error(
                        `Referenced record not found for required reference field '${path}'`
                    );
                }

                return null;
            }

            const built = entries.get(children) ?? new Map<string, unknown>();
            entries.set(children, built);

            if (!built.has(id!)) {
                const target = projectionByName(reference.projection);

                try {
                    const withIncludes = resolve(record.data, target.fields, children);
                    built.set(
                        id!,
                        mapper.present(target, { data: withIncludes, metadata: record.metadata })
                    );
                } catch (error) {
                    // the record is as good as not found, as it cannot be returned complete
                    if (
                        !(error instanceof HiddenReferenceError) ||
                        !(inArray || isNullable(reference))
                    ) {
                        throw error;
                    }

                    built.set(id!, null);
                }
            }

            return built.get(id!);
        });

    return data => resolve(data, projection.fields, includes);
}
