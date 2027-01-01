import type { PoolClient } from "pg";
import type { ProjectionScalar } from "@/schema/types/base";
import type { FileFieldType } from "@/schema/types/file";
import type { Caller } from "@/schema/types/permission";
import type {
    ProjectionField,
    ProjectionIndexedFieldName,
    ProjectionPayload,
} from "@/schema/types/projection";
import { assertValidTenantId } from "./db/name";
import {
    isDatabaseDoesNotExistError,
    isDb,
    runWithDbOrTenant,
    type DbOrTenant,
} from "./db/postgres";
import { fileResolver } from "./files/resolve";
import { incompleteFilter } from "./filters";
import { buildIncludeTree, loadIncludes, type RecordMapper } from "./includes";
import {
    afterCursorCondition,
    decodeCursor,
    encodeCursor,
    orderByClause,
    reverseColumns,
    type Cursor,
    type SortColumn,
} from "./keyset";
import {
    accessClauses,
    assertCanInclude,
    assertCanReadField,
    assertCanReadRows,
    describeRestrictions,
    readableData,
    restrictionClauses,
    SYSTEM,
} from "./permissions";
import { isNullable } from "./schema";
import type {
    DeploymentSchema,
    JsonValue,
    Projection,
    ProjectionByName,
    ProjectionMetadataMode,
    ProjectionResultWithIncludes,
    ScalarFilterForFieldType,
} from "./types";

export async function projectionDataById<
    TSchema extends DeploymentSchema,
    TProjectionName extends TSchema["projections"][number]["name"],
    TMetadataMode extends ProjectionMetadataMode = "none",
    TInclude extends string = never,
>(
    schema: TSchema,
    dbOrTenant: DbOrTenant,
    caller: Caller,
    projectionName: TProjectionName,
    id: string,
    params?: ProjectionSingleQueryFilters<TSchema, TProjectionName, TMetadataMode, TInclude>
): Promise<ProjectionEntry<TSchema, TProjectionName, TMetadataMode, TInclude> | null> {
    const query = prepareQuery(schema, caller, projectionName, params);
    const { values, whereClause } = query.where(["t.id = $1"], [id]);

    const [entry] = await readRows(dbOrTenant, query.hasIncludes, async db => {
        const result = await db.query(`${query.select()}${whereClause}`, values);
        return await query.entries(db, result.rows);
    });

    return (entry ?? null) as ProjectionEntry<
        TSchema,
        TProjectionName,
        TMetadataMode,
        TInclude
    > | null;
}

/**
 * One page of the entries which match the filter. The page is chosen by its number, or relative to
 * the cursor of another page with after or before.
 */
export async function projectionDataPage<
    TSchema extends DeploymentSchema,
    TProjectionName extends TSchema["projections"][number]["name"],
    TMetadataMode extends ProjectionMetadataMode = "none",
    TInclude extends string = never,
>(
    schema: TSchema,
    dbOrTenant: DbOrTenant,
    caller: Caller,
    projectionName: TProjectionName,
    params?: ProjectionListQueryParams<TSchema, TProjectionName, TMetadataMode, TInclude>
): Promise<ProjectionPage<ProjectionEntry<TSchema, TProjectionName, TMetadataMode, TInclude>>> {
    const { page, after, before, perPage = DEFAULT_PER_PAGE } = params?.pagination ?? {};

    if ([page, after, before].filter(value => value !== undefined).length > 1) {
        throw new Error("only one of page, after and before can be used");
    }

    const pageNumber = page ?? 1;
    assertPositiveInteger("page", pageNumber);
    assertValidPerPage(perPage);

    const query = prepareQuery(schema, caller, projectionName, params);
    const columns = query.sortColumns(params?.sort);
    const encoded = after ?? before;
    const cursor =
        encoded === undefined ? undefined : decodeCursor(encoded, projectionName, columns);
    const backwards = before !== undefined;
    // the values of the sort columns, as text for the cursors
    const select = query.select(columns.map((c, i) => `t.${c.field}::text AS __cursor${i}`));
    // fails for an invalid filter, also if there is no database to read yet
    query.where();

    let total = 0;
    let offset = (pageNumber - 1) * perPage;
    let data: unknown[] = [];

    const selectRows = async (db: PoolClient) => {
        const readFromStart = async () => {
            const { values, whereClause } = query.where();
            const result = await db.query(
                `${select}${whereClause}${orderByClause(columns)} LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
                [...values, perPage, offset]
            );
            return result.rows;
        };

        if (!cursor) {
            const { values, whereClause } = query.where();
            const count = await db.query(
                `SELECT COUNT(*) AS total FROM ${query.tableName} t${whereClause}`,
                values
            );
            total = Number(count.rows[0]!.total);
            return await readFromStart();
        }

        const direction = backwards ? reverseColumns(columns) : columns;
        const keyset = afterCursorCondition(direction, cursor);

        const all = query.where([], keyset.values);
        const count = await db.query(
            `SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE ${keyset.condition}) AS beyond FROM ${query.tableName} t${all.whereClause}`,
            all.values
        );
        total = Number(count.rows[0]!.total);
        const beyond = Number(count.rows[0]!.beyond);

        const rest = query.where([keyset.condition], keyset.values);
        const result = await db.query(
            `${select}${rest.whereClause}${orderByClause(direction)} LIMIT $${rest.values.length + 1}`,
            [...rest.values, perPage]
        );

        if (!backwards) {
            offset = total - beyond;
            return result.rows;
        }

        // there is not a whole page before the cursor any more, so this is the first page
        if (result.rows.length < perPage) {
            offset = 0;
            return await readFromStart();
        }

        offset = beyond - result.rows.length;
        return result.rows.reverse();
    };

    // one snapshot, so that the counts and the included records fit to the rows
    const rows = await readRows(dbOrTenant, true, async db => {
        const selected = await selectRows(db);
        data = await query.entries(db, selected);
        return selected;
    });

    const cursorOf = (row: Record<string, unknown>) =>
        encodeCursor(projectionName, columns, {
            values: columns.map((_, i) => row[`__cursor${i}`] as string | null),
        });

    let previousCursor: string | null = null;

    if (offset > 0 && rows.length) {
        previousCursor = cursorOf(rows[0]!);
    } else if (offset > 0 && cursor && !backwards && total) {
        // everything after the cursor is gone, the way back includes the row of the cursor
        previousCursor = encodeCursor(projectionName, columns, {
            ...(cursor satisfies Cursor),
            inclusive: true,
        });
    }

    return {
        data: data as ProjectionEntry<TSchema, TProjectionName, TMetadataMode, TInclude>[],
        pagination: {
            page: cursor ? Math.ceil(offset / perPage) + 1 : pageNumber,
            perPage,
            offset: total ? offset : 0,
            total,
            nextCursor:
                rows.length && offset + rows.length < total
                    ? cursorOf(rows[rows.length - 1]!)
                    : null,
            previousCursor,
        },
    };
}

/** all entries which match the filter at once, they all have to fit into memory */
export async function projectionDataAll<
    TSchema extends DeploymentSchema,
    TProjectionName extends TSchema["projections"][number]["name"],
    TMetadataMode extends ProjectionMetadataMode = "none",
    TInclude extends string = never,
>(
    schema: TSchema,
    dbOrTenant: DbOrTenant,
    caller: Caller,
    projectionName: TProjectionName,
    params?: ProjectionAllQueryParams<TSchema, TProjectionName, TMetadataMode, TInclude>,
    /** fails with a RowLimitError if there are more */
    maxRows?: number
): Promise<ProjectionEntry<TSchema, TProjectionName, TMetadataMode, TInclude>[]> {
    const query = prepareQuery(schema, caller, projectionName, params);
    const orderBy = orderByClause(query.sortColumns(params?.sort));
    const { values, whereClause } = query.where();

    // a single query instead of page by page: writes in between cannot shift entries between pages
    const data = await readRows(dbOrTenant, query.hasIncludes, async db => {
        const limit = maxRows === undefined ? "" : ` LIMIT ${maxRows + 1}`;
        const result = await db.query(`${query.select()}${whereClause}${orderBy}${limit}`, values);
        assertWithinRowLimit(result.rows, maxRows);
        return await query.entries(db, result.rows);
    });

    return data as ProjectionEntry<TSchema, TProjectionName, TMetadataMode, TInclude>[];
}

export const DEFAULT_PER_PAGE = 1000;
const MAX_PER_PAGE = 1000;

/** a read of all rows has found more than the caller may ask for */
export class RowLimitError extends Error {
    constructor(maxRows: number) {
        super(
            `there are more than ${maxRows} rows, use a paginated read or raise \`limits.liveReadRows\``
        );
    }
}

/** takes the rows of a statement which was limited to one more than `maxRows` */
export function assertWithinRowLimit(rows: unknown[], maxRows: number | undefined) {
    if (maxRows !== undefined && rows.length > maxRows) {
        throw new RowLimitError(maxRows);
    }
}

export function assertPositiveInteger(name: string, value: number) {
    if (!Number.isSafeInteger(value) || value < 1) {
        throw new Error(`invalid ${name} '${value}' - use an integer of at least 1`);
    }
}

export function assertValidPerPage(value: number) {
    assertPositiveInteger("perPage", value);

    if (value > MAX_PER_PAGE) {
        throw new Error(`invalid perPage '${value}' - use at most ${MAX_PER_PAGE}`);
    }
}

/** validates the params and builds the parts of the query which all reads share */
function prepareQuery(
    schema: DeploymentSchema,
    caller: Caller,
    projectionName: string,
    params:
        | {
              filter?: object;
              additionalFilters?: object[];
              include?: string | string[];
              metadata?: ProjectionMetadataMode;
          }
        | undefined
) {
    const projection = schema.projections.find(p => p.name === projectionName);

    if (!projection) {
        throw new Error(
            `unable to select data from projection that does not exist '${projectionName}'`
        );
    }

    assertCanReadRows(caller, projection);

    const filterProblem = incompleteFilter(params);
    if (filterProblem) {
        throw new Error(filterProblem);
    }

    const includePaths = normalizeIncludePaths(params?.include);

    for (const path of includePaths) {
        assertCanInclude(caller, schema.projections, projection, path);
    }

    const assertCanQuery = (field: string) => {
        if (Object.hasOwn(projection.fields, field)) {
            assertCanReadField(caller, projection, field);
        }
    };

    for (const filter of [params?.filter, ...(params?.additionalFilters ?? [])]) {
        Object.keys(filter ?? {}).forEach(assertCanQuery);
    }

    const includes = buildIncludeTree(includePaths);
    const mapper = recordMapper(caller, params?.metadata ?? "none");
    const indexedFields = new Set<string>(
        projection.index?.flatMap(index => (Array.isArray(index) ? index : [index])) ?? []
    );

    return {
        tableName: projection.dataTableName,
        hasIncludes: includes.size > 0,
        select: (columns: string[] = []) =>
            `SELECT ${["t.*", ...columns].join(", ")} FROM ${projection.dataTableName} t`,
        where: (initialWhereClauses?: string[], initialValues?: SQLValue[]) =>
            buildFilterWhereClause(
                params?.filter as any,
                projection.fields,
                indexedFields as Set<never>,
                projectionName,
                {
                    additionalFilters: params?.additionalFilters as any,
                    initialWhereClauses,
                    initialValues,
                    restrict: next =>
                        accessClauses(caller, schema.projections, projection, includes, next),
                }
            ),
        sortColumns: (sort: { field: string; direction?: "asc" | "desc" }[] | undefined) => {
            sort?.forEach(({ field }) => assertCanQuery(field));
            return buildSortColumns(sort, projection.fields, indexedFields, projectionName);
        },
        /** what the caller gets for the selected rows, with the included records */
        entries: async (db: PoolClient, rows: Record<string, unknown>[]) => {
            const files = fileResolver();
            const collecting: RecordMapper = {
                ...mapper,
                read: (target, row) => {
                    const record = mapper.read(target, row);
                    files.add(target, record.data);
                    return record;
                },
            };

            const records = rows.map(row => collecting.read(projection, row));
            const resolve = await loadIncludes(
                db,
                schema.projections,
                projection,
                records.map(record => record.data),
                includes,
                collecting
            );

            // the framework itself works with the stored ids
            if (caller !== SYSTEM) {
                await files.resolve(db);
            }

            return records.map(({ data, metadata }) =>
                mapper.present(projection, { data: resolve(data), metadata })
            );
        },
    };
}

/**
 * With snapshot all queries of the read see the same state, a command has a transaction of its own.
 * The database of a tenant is only created once something is published for it.
 */
async function readRows<Row>(
    dbOrTenant: DbOrTenant,
    snapshot: boolean,
    read: (db: PoolClient) => Promise<Row[]>
): Promise<Row[]> {
    if (typeof dbOrTenant === "string") {
        // the id is part of the connection string
        assertValidTenantId(dbOrTenant);
    }

    try {
        return await runWithDbOrTenant(dbOrTenant, async db => {
            if (snapshot && !isDb(dbOrTenant)) {
                await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY;");
            }

            return await read(db);
        });
    } catch (error) {
        if (isDatabaseDoesNotExistError(error)) {
            return [];
        }
        throw error;
    }
}

function buildSortColumns(
    sort: { field: string; direction?: "asc" | "desc" }[] | undefined,
    fields: Projection["fields"],
    indexedFields: ReadonlySet<string>,
    projectionName: string
): SortColumn[] {
    const columns = (sort ?? []).map(({ field, direction = "asc" }): SortColumn => {
        if (!indexedFields.has(field)) {
            throw new Error(
                `Sort field '${field}' is not indexed for projection ${projectionName}`
            );
        }

        if (direction !== "asc" && direction !== "desc") {
            throw new Error(`Invalid sort direction '${String(direction)}' for field '${field}'`);
        }

        return { field, direction, nullable: isNullable(fields[field]!) };
    });

    // the id makes the order total, otherwise pages could overlap
    return [...columns, { field: "id", direction: "asc", nullable: false }];
}

export type ProjectionEntry<
    TSchema extends DeploymentSchema,
    TProjectionName extends TSchema["projections"][number]["name"],
    TMetadataMode extends ProjectionMetadataMode = "none",
    TInclude extends string = never,
> = ProjectionResultWithIncludes<
    TSchema,
    ProjectionByName<TSchema, TProjectionName>,
    TInclude,
    TMetadataMode
>;

export interface ProjectionPage<Entry> {
    data: Entry[];
    pagination: {
        page: number;
        perPage: number;
        /** how many matching entries come before the ones of this page */
        offset: number;
        /** the number of entries which match the filter, on all pages together */
        total: number;
        /** for the page after this one, null on the last page */
        nextCursor: string | null;
        /** for the page before this one, null on the first page */
        previousCursor: string | null;
    };
}

export type ProjectionSingleQueryFilters<
    TSchema extends DeploymentSchema,
    TProjectionName extends TSchema["projections"][number]["name"],
    TMetadataMode extends ProjectionMetadataMode = "none",
    TInclude extends string = never,
    TProjection extends ProjectionByName<TSchema, TProjectionName> = ProjectionByName<
        TSchema,
        TProjectionName
    >,
> = {
    filter?: Partial<{
        [
            K in Extract<ProjectionIndexedFieldName<TProjection>, keyof TProjection["fields"]>
        ]: ScalarFilterForFieldType<NonNullable<TProjection["fields"][K]>>;
    }>;
    additionalFilters?: Partial<{
        [
            K in Extract<ProjectionIndexedFieldName<TProjection>, keyof TProjection["fields"]>
        ]: ScalarFilterForFieldType<NonNullable<TProjection["fields"][K]>>;
    }>[];
    include?: TInclude | TInclude[];
    metadata?: TMetadataMode;
};

export type ProjectionAllQueryParams<
    TSchema extends DeploymentSchema,
    TProjectionName extends TSchema["projections"][number]["name"],
    TMetadataMode extends ProjectionMetadataMode = "none",
    TInclude extends string = never,
> = ProjectionSingleQueryFilters<TSchema, TProjectionName, TMetadataMode, TInclude> & {
    sort?: {
        field: ProjectionIndexedFieldName<
            Extract<TSchema["projections"][number], { name: TProjectionName }>
        >;
        direction?: "asc" | "desc";
    }[];
};

export type ProjectionListQueryParams<
    TSchema extends DeploymentSchema,
    TProjectionName extends TSchema["projections"][number]["name"],
    TMetadataMode extends ProjectionMetadataMode = "none",
    TInclude extends string = never,
> = ProjectionAllQueryParams<TSchema, TProjectionName, TMetadataMode, TInclude> & {
    /** at most one of page, after and before can be used, without them it is the first page */
    pagination?: {
        perPage?: number; // default and maximum 1000
        page?: number; // start at 1
        /** nextCursor of a page with the same sort */
        after?: string;
        /** previousCursor of a page with the same sort */
        before?: string;
    };
};

function normalizeIncludePaths<TIncludePath extends string>(
    includeOption?: TIncludePath | TIncludePath[]
): TIncludePath[] {
    if (includeOption === undefined) {
        return [];
    }

    return Array.isArray(includeOption) ? includeOption : [includeOption];
}

export const isScalarField = (
    fieldType: ProjectionField<string>
): fieldType is ProjectionScalar | FileFieldType => {
    return typeof fieldType === "string";
};

/** `{ projection: "teams" }`: a column with the id of a row, not an array of them */
const isReferenceField = (fieldType: ProjectionField<string>) =>
    typeof fieldType !== "string" && "projection" in fieldType && !("elementType" in fieldType);

type SQLScalar = string | number | boolean;
type SQLValue = SQLScalar | null | SQLScalar[];

function buildFilterWhereClause<
    TSchema extends DeploymentSchema,
    TProjectionName extends TSchema["projections"][number]["name"],
    TProjection extends ProjectionByName<TSchema, TProjectionName> = ProjectionByName<
        TSchema,
        TProjectionName
    >,
>(
    filter:
        | Partial<{
              [
                  K in Extract<ProjectionIndexedFieldName<TProjection>, keyof TProjection["fields"]>
              ]: ScalarFilterForFieldType<NonNullable<TProjection["fields"][K]>>;
          }>
        | undefined,
    fields: ProjectionByName<TSchema, TProjectionName>["fields"],
    indexedFields: ReadonlySet<ProjectionIndexedFieldName<TProjection>>,
    projectionName: string,
    options: {
        additionalFilters?: Partial<{
            [
                K in Extract<ProjectionIndexedFieldName<TProjection>, keyof TProjection["fields"]>
            ]: ScalarFilterForFieldType<NonNullable<TProjection["fields"][K]>>;
        }>[];
        initialWhereClauses?: string[];
        initialValues?: SQLValue[];
        /** conditions of the caller's claims, given the number of the next placeholder */
        restrict?: (nextPlaceholder: number) => { clauses: string[]; values: unknown[] };
    } = {}
): {
    values: SQLValue[];
    whereClause: string;
} {
    const values: SQLValue[] = [...(options.initialValues ?? [])];
    const whereClauses: string[] = [...(options.initialWhereClauses ?? [])];
    const scalarFilterKeys = new Set([
        "eq",
        "ne",
        "in",
        "notIn",
        "gt",
        "gte",
        "lt",
        "lte",
        "like",
        "ilike",
        "isNull",
        "isNotNull",
    ]);
    const jsonFilterKeys = new Set(["eq", "ne", "contains", "containedBy", "isNull", "isNotNull"]);

    for (const activeFilter of [filter, ...(options.additionalFilters ?? [])]) {
        if (!activeFilter) {
            continue;
        }

        for (const field of Object.keys(activeFilter) as Extract<
            ProjectionIndexedFieldName<TProjection>,
            keyof TProjection["fields"]
        >[]) {
            const filterConfig = activeFilter[field];

            if (!filterConfig) {
                continue;
            }

            if (!indexedFields.has(field)) {
                throw new Error(
                    `Filter field '${field}' is not indexed for projection ${projectionName}`
                );
            }

            const fieldType = fields[field] as ProjectionField<string> | undefined;

            if (fieldType === undefined) {
                throw new Error(
                    `Filter field '${field}' does not exist for projection ${projectionName}`
                );
            }

            const filterKeys = Object.keys(filterConfig);
            // a reference is an id in a varchar column, it filters like a string
            const scalarColumn = isScalarField(fieldType) || isReferenceField(fieldType);

            if (scalarColumn) {
                const invalidKeys = filterKeys.filter(key => !scalarFilterKeys.has(key));

                if (invalidKeys.length) {
                    throw new Error(
                        `Invalid scalar filter operator(s) '${invalidKeys.join(",")}' for field '${field}'`
                    );
                }
            } else {
                const invalidKeys = filterKeys.filter(key => !jsonFilterKeys.has(key));

                if (invalidKeys.length) {
                    throw new Error(
                        `Invalid JSON filter operator(s) '${invalidKeys.join(",")}' for field '${field}'`
                    );
                }
            }

            const addValueClause = (
                operatorSql: "=" | "<>" | ">" | ">=" | "<" | "<=" | "LIKE" | "ILIKE",
                value: SQLScalar
            ) => {
                values.push(value);
                whereClauses.push(`t.${field} ${operatorSql} $${values.length}`);
            };

            const addListClause = (
                operatorSql: "IN" | "NOT IN",
                list: Array<string | number | boolean>
            ) => {
                if (!list.length) {
                    throw new Error(
                        `Filter '${operatorSql}' for field '${field}' requires at least one value`
                    );
                }

                const placeholders = list.map(value => {
                    values.push(value);

                    return `$${values.length}`;
                });

                whereClauses.push(`t.${field} ${operatorSql} (${placeholders.join(", ")})`);
            };

            const addJsonClause = (operatorSql: "=" | "<>" | "@>" | "<@", value: JsonValue) => {
                values.push(JSON.stringify(value));
                whereClauses.push(`t.${field} ${operatorSql} $${values.length}::jsonb`);
            };

            if (scalarColumn) {
                if (filterConfig.eq !== undefined) {
                    addValueClause("=", filterConfig.eq as SQLScalar);
                }

                if (filterConfig.ne !== undefined) {
                    addValueClause("<>", filterConfig.ne as SQLScalar);
                }

                if ("in" in filterConfig && filterConfig.in !== undefined) {
                    addListClause("IN", filterConfig.in as Array<string | number | boolean>);
                }

                if ("notIn" in filterConfig && filterConfig.notIn !== undefined) {
                    addListClause("NOT IN", filterConfig.notIn as Array<string | number | boolean>);
                }

                if ("gt" in filterConfig && filterConfig.gt !== undefined) {
                    addValueClause(">", filterConfig.gt as SQLScalar);
                }

                if ("gte" in filterConfig && filterConfig.gte !== undefined) {
                    addValueClause(">=", filterConfig.gte as SQLScalar);
                }

                if ("lt" in filterConfig && filterConfig.lt !== undefined) {
                    addValueClause("<", filterConfig.lt as SQLScalar);
                }

                if ("lte" in filterConfig && filterConfig.lte !== undefined) {
                    addValueClause("<=", filterConfig.lte as SQLScalar);
                }

                if ("like" in filterConfig && filterConfig.like !== undefined) {
                    addValueClause("LIKE", `%${String(filterConfig.like)}%`);
                }

                if ("ilike" in filterConfig && filterConfig.ilike !== undefined) {
                    addValueClause("ILIKE", `%${String(filterConfig.ilike)}%`);
                }

                if ("isNull" in filterConfig && filterConfig.isNull === true) {
                    whereClauses.push(`t.${field} IS NULL`);
                }

                if ("isNotNull" in filterConfig && filterConfig.isNotNull === true) {
                    whereClauses.push(`t.${field} IS NOT NULL`);
                }

                continue;
            }

            if (filterConfig.eq !== undefined) {
                addJsonClause("=", filterConfig.eq as JsonValue);
            }

            if (filterConfig.ne !== undefined) {
                addJsonClause("<>", filterConfig.ne as JsonValue);
            }

            if ("contains" in filterConfig && filterConfig.contains !== undefined) {
                addJsonClause("@>", filterConfig.contains as JsonValue);
            }

            if ("containedBy" in filterConfig && filterConfig.containedBy !== undefined) {
                addJsonClause("<@", filterConfig.containedBy as JsonValue);
            }

            if ("isNull" in filterConfig && filterConfig.isNull === true) {
                whereClauses.push(`t.${field} IS NULL`);
            }

            if ("isNotNull" in filterConfig && filterConfig.isNotNull === true) {
                whereClauses.push(`t.${field} IS NOT NULL`);
            }
        }
    }

    const restriction = options.restrict?.(values.length + 1);

    if (restriction) {
        whereClauses.push(...restriction.clauses);
        values.push(...(restriction.values as SQLValue[]));
    }

    const whereClause = whereClauses.length ? ` WHERE ${whereClauses.join(" AND ")}` : "";

    return {
        values,
        whereClause,
    };
}

function recordMapper(caller: Caller, metadataMode: ProjectionMetadataMode): RecordMapper {
    return {
        restrict: (projection, next) => restrictionClauses(caller, projection, next),
        describeRestrictions: projection => describeRestrictions(caller, projection),
        read: (projection, row) => mapRowToProjectionFields(row, projection.fields),
        present: (projection, { data, metadata }) => {
            const readable = readableData(caller, projection, data);

            return metadataMode === "all" ? { data: readable, metadata } : readable;
        },
    };
}

// pg returns BIGINT and NUMERIC columns as strings
function parseColumnValue(fieldType: ProjectionField<string>, value: unknown) {
    const isNumber = typeof fieldType === "string" && /^(Int|Float)(\||$)/.test(fieldType);

    return isNumber && value !== null ? Number(value) : value;
}

export function mapRowToProjectionFields<
    TProjectionName extends string,
    TSchema extends DeploymentSchema,
    TProjection extends ProjectionByName<TSchema, TProjectionName> = ProjectionByName<
        TSchema,
        TProjectionName
    >,
    TProjectionFields extends TProjection["fields"] = TProjection["fields"],
>(
    row: Record<string, unknown>,
    fields: TProjectionFields
): {
    data: ProjectionPayload<TProjectionFields>;
    metadata: { lastSerial: number };
} {
    const transformedRow: Record<string, unknown> = { id: row.id };

    for (const [fieldName, fieldType] of Object.entries(
        fields as Record<string, ProjectionField<string>>
    )) {
        const value = row[fieldName.toLowerCase()];

        if (value !== undefined) {
            transformedRow[fieldName] = parseColumnValue(fieldType, value);
        }
    }

    return {
        data: transformedRow as ProjectionPayload<TProjectionFields>,
        metadata: { lastSerial: Number(row.last_serial ?? 0) },
    };
}
