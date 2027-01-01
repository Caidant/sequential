import type { Caller } from "@/schema/types/permission";
import type { QueryPage, QueryPagination } from "@/schema/types/query";
import {
    assertPositiveInteger,
    assertValidPerPage,
    assertWithinRowLimit,
    DEFAULT_PER_PAGE,
} from "./data";
import { runWithDbOrTenant, type DbOrTenant } from "./db/postgres";
import {
    afterCursorCondition,
    decodeCursor,
    encodeCursor,
    orderByClause,
    reverseColumns,
    type Cursor,
    type SortColumn,
} from "./keyset";
import { assertCanRunQuery, queryRestrictionClauses } from "./permissions";
import { compileQuerySql } from "./querySql";
import { isNullable } from "./schema";
import type { DeploymentSchema, Query } from "./types";

/** a query which takes longer is cancelled, so that it cannot block the database */
const QUERY_TIMEOUT_MS = 10_000;

/** every row of a page carries the number of all rows, of which the page is a part */
const TOTAL_COLUMN = "sequential_total";
/** the values of the sort columns of a row, as text, for the cursors */
const CURSOR_COLUMN = "sequential_cursor";

type Row = Record<string, unknown>;

/**
 * Runs the sql of the query with the params, in a read-only transaction (the one of a command, if
 * there is one). The permissions of the projections are not applied, only the ones of the query.
 *
 * @param params may come from a client, so they are validated
 * @returns all rows, with the columns and types of `result` if the query declares it
 */
export async function executeQueryAll(
    schema: DeploymentSchema,
    dbOrTenant: DbOrTenant,
    caller: Caller,
    queryName: string,
    params?: object,
    /** fails with a RowLimitError if there are more */
    maxRows?: number
): Promise<Row[]> {
    const query = findQuery(schema, caller, queryName);
    const relation = relationOf(caller, query);
    const values = [...paramValues(query, relation.names, params), ...relation.claimValues];

    const rows = await readOnly(dbOrTenant, run =>
        run(allStatement(relation, query, maxRows === undefined ? undefined : maxRows + 1), values)
    );
    assertWithinRowLimit(rows, maxRows);

    return rows.map(row => mapRow(query, row));
}

/**
 * One page of the rows, chosen by its number or relative to the cursor of another page. The rows
 * which the claims of the caller allow are counted and paginated, so the page, the total and the
 * cursors never contain what the caller must not see.
 *
 * @param pagination may come from a client, so it is validated
 */
export async function executeQueryPage(
    schema: DeploymentSchema,
    dbOrTenant: DbOrTenant,
    caller: Caller,
    queryName: string,
    params?: object,
    pagination?: object
): Promise<QueryPage<Row>> {
    const { page, perPage, after, before } = parsePagination(pagination);
    const query = findQuery(schema, caller, queryName);
    const columns = sortColumnsOf(query);
    const encoded = after ?? before;

    if (encoded !== undefined && !columns.length) {
        throw new Error(`query '${query.name}' has no sort, which cursors need`);
    }

    const key = cursorKey(query);
    const cursor = encoded === undefined ? undefined : decodeCursor(encoded, key, columns);
    const backwards = before !== undefined;
    const relation = relationOf(caller, query);
    const base = [...paramValues(query, relation.names, params), ...relation.claimValues];

    let offset = (page - 1) * perPage;
    let total = 0;
    let rows: Row[] = [];

    await readOnly(dbOrTenant, async run => {
        const pageText = pageStatement(relation, query);
        const readPage = (at: number, count = perPage) => run(pageText, [...base, count, at]);

        if (!cursor) {
            rows = await readPage(offset);
            // a page behind the last one has no row which tells the total
            total = rows.length || offset === 0 ? totalOf(rows) : totalOf(await readPage(0, 1));
            return;
        }

        const keyset = cursorStatements(relation, query, cursor, backwards);
        const counted = (await run(keyset.count, [...base, ...keyset.values]))[0]!;
        total = Number(counted.total);
        const beyond = Number(counted.beyond);
        const result = await run(keyset.rows, [...base, ...keyset.values, perPage]);

        if (!backwards) {
            offset = total - beyond;
            rows = result;
        } else if (result.length < perPage) {
            // there is not a whole page before the cursor any more, so this is the first page
            offset = 0;
            rows = await readPage(0);
        } else {
            offset = beyond - result.length;
            rows = result.reverse();
        }
    });

    const pageNumber = cursor ? Math.ceil(offset / perPage) + 1 : page;
    const hasNext = offset + rows.length < total;

    const cursorOf = (row: Row) =>
        encodeCursor(key, columns, {
            values: columns.map((_, i) => row[`${CURSOR_COLUMN}${i}`] as string | null),
        });

    let previousCursor: string | null = null;
    let nextCursor: string | null = null;

    if (columns.length) {
        nextCursor = rows.length && hasNext ? cursorOf(rows[rows.length - 1]!) : null;

        if (offset > 0 && rows.length) {
            previousCursor = cursorOf(rows[0]!);
        } else if (offset > 0 && cursor && !backwards && total) {
            // everything after the cursor is gone, the way back includes the row of the cursor
            previousCursor = encodeCursor(key, columns, { ...cursor, inclusive: true });
        }
    }

    return {
        data: rows.map(row => mapRow(query, row)),
        pagination: {
            page: pageNumber,
            perPage,
            offset: total ? offset : 0,
            total,
            nextPage: hasNext ? pageNumber + 1 : null,
            previousPage: pageNumber > 1 ? pageNumber - 1 : null,
            nextCursor,
            previousCursor,
        },
    };
}

function findQuery(schema: DeploymentSchema, caller: Caller, queryName: string) {
    const query = schema.queries?.find(({ name }) => name === queryName);

    if (!query) {
        throw new Error(`unknown query '${queryName}'`);
    }

    assertCanRunQuery(caller, query);
    return query;
}

function parsePagination(pagination: object | undefined) {
    if (pagination !== undefined && (typeof pagination !== "object" || pagination === null)) {
        throw new Error("the pagination has to be an object");
    }

    const {
        page,
        perPage = DEFAULT_PER_PAGE,
        after,
        before,
        ...other
    } = (pagination ?? {}) as QueryPagination;
    const [unknown] = Object.keys(other);

    if (unknown) {
        throw new Error(
            `the pagination has no option '${unknown}', use perPage, page, after and before`
        );
    }
    if ([page, after, before].filter(value => value !== undefined).length > 1) {
        throw new Error("only one of page, after and before can be used");
    }
    if ([after, before].some(cursor => cursor !== undefined && typeof cursor !== "string")) {
        throw new Error("a cursor has to be a string");
    }

    assertPositiveInteger("page", page ?? 1);
    assertValidPerPage(perPage);

    return { page: page ?? 1, perPage, after, before };
}

const totalOf = (rows: Row[]) => (rows[0] ? Number(rows[0][TOTAL_COLUMN]) : 0);

type RunStatement = (text: string, values: unknown[]) => Promise<Row[]>;

async function readOnly<Result>(
    dbOrTenant: DbOrTenant,
    work: (run: RunStatement) => Promise<Result>
) {
    return await runWithDbOrTenant(dbOrTenant, async db => {
        // Rolled back at the end, so that nothing of it stays in the transaction of a command,
        // which writes afterwards.
        await db.query("SAVEPOINT sequential_query;");

        try {
            await db.query("SET LOCAL transaction_read_only = on;");
            await db.query(`SET LOCAL statement_timeout = ${QUERY_TIMEOUT_MS};`);

            return await work(async (text, values) => (await db.query(text, values)).rows as Row[]);
        } finally {
            await db.query("ROLLBACK TO SAVEPOINT sequential_query;");
            await db.query("RELEASE SAVEPOINT sequential_query;");
        }
    });
}

// The statements. The sql of the query is the table `t` of all of them, which the claims of the
// caller limit before anything else is done with its rows. The values of the params come first,
// then the ones of the claims, then the ones which a statement adds.

const cursorKey = (query: Query) => `query:${query.name}`;

function sortColumnsOf(query: Query): SortColumn[] {
    return (query.sort ?? []).map(({ field, direction = "asc" }) => ({
        field,
        direction,
        nullable: isNullable(query.result![field]!),
    }));
}

/** the sql with numbered params, and what limits its rows to the ones the caller may access */
export function relationOf(caller: Caller, query: Query) {
    const { text, names } = compileQuerySql(query.sql);
    const { clauses, values } = queryRestrictionClauses(caller, query, names.length + 1, "t");

    return {
        text,
        names,
        clauses,
        claimValues: values,
        // the line break ends a comment in the last line
        from: `FROM (${text.replace(/[\s;]+$/, "")}\n) AS t`,
    };
}

type Relation = ReturnType<typeof relationOf>;

const whereOf = (clauses: string[]) => (clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "");
const sortOf = (columns: SortColumn[]) => (columns.length ? orderByClause(columns) : "");
const cursorColumns = (columns: SortColumn[]) =>
    columns.map(({ field }, i) => `, t.${field}::text AS ${CURSOR_COLUMN}${i}`).join("");

/** all rows, in the order of the sort if there is one */
export function allStatement(relation: Relation, query: Query, limit?: number) {
    const columns = sortColumnsOf(query);

    if (!relation.clauses.length && !columns.length && limit === undefined) {
        return relation.text;
    }

    return `SELECT t.* ${relation.from}${whereOf(relation.clauses)}${sortOf(columns)}${limit === undefined ? "" : ` LIMIT ${limit}`};`;
}

/** a page, by its offset. Takes the number of rows and the offset after all values */
export function pageStatement(relation: Relation, query: Query) {
    const columns = sortColumnsOf(query);
    const first = relation.names.length + relation.claimValues.length + 1;

    return (
        `SELECT t.*, COUNT(*) OVER () AS ${TOTAL_COLUMN}${cursorColumns(columns)} ` +
        `${relation.from}${whereOf(relation.clauses)}${sortOf(columns)} ` +
        `LIMIT $${first} OFFSET $${first + 1};`
    );
}

/**
 * The statements for the page which comes after the cursor (or before it, if `backwards`): one
 * which counts the rows, with the ones which are beyond the cursor, and one which takes them,
 * and the values of the cursor which both need after all others. The one which takes the rows
 * also takes how many rows after all values.
 */
export function cursorStatements(
    relation: Relation,
    query: Query,
    cursor: Cursor,
    backwards: boolean
) {
    const columns = sortColumnsOf(query);
    const direction = backwards ? reverseColumns(columns) : columns;
    const known = relation.names.length + relation.claimValues.length;
    const keyset = afterCursorCondition(direction, cursor, known + 1);

    return {
        values: keyset.values,
        count:
            `SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE ${keyset.condition}) AS beyond ` +
            `${relation.from}${whereOf(relation.clauses)};`,
        rows:
            `SELECT t.*${cursorColumns(columns)} ${relation.from}` +
            `${whereOf([...relation.clauses, keyset.condition])}${orderByClause(direction)} ` +
            `LIMIT $${known + keyset.values.length + 1};`,
    };
}

/** every statement which the query can be run with, to let postgres check them */
export function statementsOf(caller: Caller, query: Query) {
    const relation = relationOf(caller, query);
    const statements = [allStatement(relation, query), pageStatement(relation, query)];

    if (query.sort?.length) {
        const cursor = { values: query.sort.map(() => "1") };

        for (const backwards of [false, true]) {
            const { count, rows } = cursorStatements(relation, query, cursor, backwards);
            statements.push(count, rows);
        }
    }

    return statements;
}

function paramValues(query: Query, names: string[], params: object | undefined) {
    if (params !== undefined && (typeof params !== "object" || params === null)) {
        throw new Error(`the params of query '${query.name}' have to be an object`);
    }

    const given = (params ?? {}) as Record<string, unknown>;
    const declared = query.params ?? {};

    for (const name of Object.keys(given)) {
        if (!Object.hasOwn(declared, name)) {
            throw new Error(`query '${query.name}' has no param '${name}'`);
        }
    }

    return names.map(name => {
        const type = declared[name]!;
        const value = given[name];

        if (value === undefined || value === null) {
            if (!isNullable(type)) {
                throw new Error(`query '${query.name}' needs the param '${name}'`);
            }
            return null;
        }

        if (!hasType(type, value)) {
            throw new Error(`the param '${name}' of query '${query.name}' is no ${type}`);
        }

        return value;
    });
}

function hasType(type: string, value: unknown) {
    switch (type.split("|")[0]) {
        case "Int":
            return Number.isSafeInteger(value);
        case "Float":
            return typeof value === "number" && Number.isFinite(value);
        case "Boolean":
            return typeof value === "boolean";
        default:
            return typeof value === "string";
    }
}

/** only the declared columns, with the types of the schema (pg returns BIGINT and NUMERIC as strings) */
function mapRow(query: Query, row: Row) {
    const { result } = query;

    if (!result) {
        const { [TOTAL_COLUMN]: _total, ...columns } = row;
        return columns;
    }

    const mapped: Row = {};

    for (const [column, type] of Object.entries(result)) {
        // postgres lowercases names which are not quoted
        const key = Object.hasOwn(row, column) ? column : column.toLowerCase();

        if (!Object.hasOwn(row, key)) {
            throw new Error(`query '${query.name}' did not return the column '${column}'`);
        }

        const value = row[key];

        if (value === null || value === undefined) {
            if (!isNullable(type)) {
                throw new Error(`column '${column}' of query '${query.name}' is null`);
            }
            mapped[column] = null;
        } else {
            mapped[column] = /^(Int|Float)(\||$)/.test(type) ? Number(value) : value;
        }
    }

    return mapped;
}
