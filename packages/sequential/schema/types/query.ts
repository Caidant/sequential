import type { ProjectionScalar, ScalarValue } from "./base";
import type { QueryPermissions } from "./permission";
import type { Projection } from "./projection";

type ProjectionNameOf<P> = P extends { name: infer N extends string } ? N : never;

export type ProjectionNamesOf<Projections extends readonly unknown[]> = ProjectionNameOf<
    Projections[number]
>;

type TablesForNames<
    Projections extends readonly unknown[],
    Names extends string,
> = Projections[number] extends infer P
    ? P extends { name: infer N extends string; dataTableName: infer T extends string }
        ? N extends Names
            ? T
            : never
        : never
    : never;

type Whitespace = " " | "\n" | "\t" | "\r";

type TrimLeft<S extends string> = S extends `${Whitespace}${infer Rest}` ? TrimLeft<Rest> : S;

type TakeIdentifier<S extends string, Acc extends string = ""> = S extends `${infer C}${infer Rest}`
    ? C extends Whitespace | "," | ";" | "(" | ")"
        ? [Acc, S]
        : TakeIdentifier<Rest, `${Acc}${C}`>
    : [Acc, ""];

type ValidateFrom<
    SQL extends string,
    Tables extends string,
> = SQL extends `${string}FROM ${infer Rest}`
    ? ValidateTable<Rest, SQL, Tables>
    : SQL extends `${string}JOIN ${infer Rest}`
      ? ValidateTable<Rest, SQL, Tables>
      : SQL;

type ValidateTable<Rest extends string, OriginalSQL extends string, Tables extends string> =
    TakeIdentifier<TrimLeft<Rest>> extends [
        infer Table extends string,
        infer Remaining extends string,
    ]
        ? Table extends Tables
            ? ValidateFrom<Remaining, Tables> extends infer Result
                ? Result extends { __error__: string }
                    ? Result
                    : OriginalSQL
                : never
            : {
                  __error__: `Invalid table '${Table}' is not available in the selected projections. Available tables: ${Tables}`;
              }
        : OriginalSQL;

type TakeName<S extends string> =
    TrimLeft<S> extends `${infer Name} ${infer Rest}`
        ? Uppercase<TrimLeft<Rest>> extends `AS (${string}`
            ? TrimLeft<Name>
            : never
        : never;

export type CteNames<SQL extends string> =
    TrimLeft<SQL> extends `${infer Keyword} ${infer Rest}`
        ? Uppercase<Keyword> extends "WITH"
            ? CteNamesFromList<Rest>
            : never
        : never;

type CteNamesFromList<S extends string> = S extends `${infer First},${infer Rest}`
    ? TakeName<First> | CteNamesFromList<Rest>
    : TakeName<S>;

type ForbiddenSQL =
    | "INSERT"
    | "UPDATE"
    | "DELETE"
    | "UPSERT"
    | "MERGE"
    | "CREATE"
    | "ALTER"
    | "DROP"
    | "TRUNCATE"
    | "REPLACE"
    | "GRANT"
    | "REVOKE"
    | "COMMENT"
    | "CALL"
    | "DO"
    | "COPY"
    | "VACUUM"
    | "REFRESH";

type ForbiddenPattern<K extends string> =
    `${K} ` | ` ${K} ` | ` ${K};` | `(${K} ` | ` ${K})` | `;${K} `;

type ValidateReadOnly<SQL extends string> =
    Uppercase<SQL> extends `${string}${ForbiddenPattern<ForbiddenSQL>}${string}`
        ? { __error__: "Only read-only SQL statements are allowed." }
        : SQL;

type SQLKeywords =
    | "SELECT"
    | "FROM"
    | "JOIN"
    | "INNER"
    | "LEFT"
    | "RIGHT"
    | "FULL"
    | "OUTER"
    | "CROSS"
    | "ON"
    | "AS"
    | "WITH"
    | "RECURSIVE"
    | "WHERE"
    | "AND"
    | "OR"
    | "NOT"
    | "IN"
    | "IS"
    | "NULL"
    | "GROUP"
    | "BY"
    | "ORDER"
    | "ASC"
    | "DESC"
    | "HAVING"
    | "LIMIT"
    | "OFFSET"
    | "UNION"
    | "ALL"
    | "DISTINCT"
    | "CASE"
    | "WHEN"
    | "THEN"
    | "ELSE"
    | "END";

type ValidateKeywordCase<SQL extends string> = SQL extends `${infer Word} ${infer Rest}`
    ? Uppercase<Word> extends SQLKeywords
        ? Word extends Uppercase<Word>
            ? ValidateKeywordCase<Rest>
            : { __error__: `SQL keyword '${Word}' must be uppercase.` }
        : ValidateKeywordCase<Rest>
    : Uppercase<SQL> extends SQLKeywords
      ? SQL extends Uppercase<SQL>
          ? SQL
          : { __error__: `SQL keyword '${SQL}' must be uppercase.` }
      : SQL;

type IdentifierChar =
    | "a"
    | "b"
    | "c"
    | "d"
    | "e"
    | "f"
    | "g"
    | "h"
    | "i"
    | "j"
    | "k"
    | "l"
    | "m"
    | "n"
    | "o"
    | "p"
    | "q"
    | "r"
    | "s"
    | "t"
    | "u"
    | "v"
    | "w"
    | "x"
    | "y"
    | "z"
    | "A"
    | "B"
    | "C"
    | "D"
    | "E"
    | "F"
    | "G"
    | "H"
    | "I"
    | "J"
    | "K"
    | "L"
    | "M"
    | "N"
    | "O"
    | "P"
    | "Q"
    | "R"
    | "S"
    | "T"
    | "U"
    | "V"
    | "W"
    | "X"
    | "Y"
    | "Z"
    | "0"
    | "1"
    | "2"
    | "3"
    | "4"
    | "5"
    | "6"
    | "7"
    | "8"
    | "9"
    | "_";

type TakeParamName<S extends string, Acc extends string = ""> = S extends `${infer C}${infer Rest}`
    ? C extends IdentifierChar
        ? TakeParamName<Rest, `${Acc}${C}`>
        : Acc
    : Acc;

/** the text without the parts in single quotes, which cannot contain params */
type WithoutQuoted<S extends string> = S extends `${infer Before}'${string}'${infer After}`
    ? `${Before} ${WithoutQuoted<After>}`
    : S;

type ParamNamesIn<S extends string> = S extends `${string}$${infer Rest}`
    ? TakeParamName<Rest> | ParamNamesIn<Rest>
    : never;

/** every `$name` of the sql is a param, and every param is used */
type ValidateParams<SQL extends string, ParamNames extends string> =
    Exclude<ParamNamesIn<WithoutQuoted<SQL>>, ParamNames | ""> extends infer Unknown extends string
        ? [Unknown] extends [never]
            ? Exclude<ParamNames, ParamNamesIn<WithoutQuoted<SQL>>> extends infer Unused extends
                  string
                ? [Unused] extends [never]
                    ? SQL
                    : { __error__: `Param '${Unused}' is not used in the sql.` }
                : never
            : { __error__: `Placeholder '$${Unknown}' is not declared in params.` }
        : never;

type ValidatedSQL<SQL extends string, Tables extends string, ParamNames extends string> =
    ValidateReadOnly<SQL> extends { __error__: string }
        ? ValidateReadOnly<SQL>
        : ValidateKeywordCase<SQL> extends { __error__: string }
          ? ValidateKeywordCase<SQL>
          : ValidateFrom<SQL, Tables> extends infer Result
            ? Result extends { __error__: string }
                ? Result
                : ValidateParams<SQL, ParamNames>
            : never;

/** the values which a query takes by name, and the columns it returns */
export type QueryColumns = Record<string, ProjectionScalar>;

/** the names of the columns, none if there are none (the keys of `never` would be all strings) */
type ColumnNames<Columns> = [NonNullable<Columns>] extends [never]
    ? never
    : keyof NonNullable<Columns> & string;

export type Query<
    QueryNames extends string,
    Projections extends readonly Projection<any, any, any, any, any, any>[],
    SelectedNames extends ProjectionNamesOf<Projections>,
    AllowedTables extends string,
    SQL extends string,
    Params extends QueryColumns | undefined = undefined,
    Result extends QueryColumns | undefined = undefined,
> = {
    name: QueryNames;
    projections: SelectedNames[];
    /** read-only, `$name` is replaced by the param with this name */
    sql: ValidatedSQL<
        SQL,
        AllowedTables | TablesForNames<Projections, SelectedNames>,
        ColumnNames<Params>
    >;
    /** the types of the `$name` params of the sql, they are validated when the query runs */
    params?: Params;
    /** the columns of the rows which the sql returns. Without it the rows are not typed */
    result?: Result;
    // not inferred, or the columns would be taken from the restrictions
    /**
     * The order of the rows, by columns of `result`. Without it the order of the sql is used, and
     * there are no cursors. With it the last column has to be unique, or pages overlap.
     */
    sort?: readonly { field: NoInfer<ColumnNames<Result>>; direction?: "asc" | "desc" }[];
    permissions?: QueryPermissions<NoInfer<ColumnNames<Result>>>;
};

type Flatten<T> = { [K in keyof T]: T[K] };

type AnyQuery = {
    name: string;
    params?: QueryColumns | undefined;
    result?: QueryColumns | undefined;
};

export type QueryNameOf<Queries extends readonly AnyQuery[]> = Queries[number]["name"];

type QueryByName<Queries extends readonly AnyQuery[], N extends string> = Extract<
    Queries[number],
    { name: N }
>;

type NullableKeys<Columns> = {
    [K in keyof Columns]: null extends ScalarValue<Columns[K] & string> ? K : never;
}[keyof Columns];

type ColumnValues<Columns> = Flatten<
    {
        [K in Exclude<keyof Columns, NullableKeys<Columns>>]: ScalarValue<Columns[K] & string>;
    } & {
        // a missing param is null
        [K in NullableKeys<Columns>]?: ScalarValue<Columns[K] & string>;
    }
>;

/** the params which the query takes, nothing if it has none */
export type QueryParamsOf<Queries extends readonly AnyQuery[], N extends string> = [
    NonNullable<QueryByName<Queries, N>["params"]>,
] extends [never]
    ? Record<never, never>
    : ColumnValues<NonNullable<QueryByName<Queries, N>["params"]>>;

/** the rows which the query returns */
export type QueryRowOf<Queries extends readonly AnyQuery[], N extends string> = [
    NonNullable<QueryByName<Queries, N>["result"]>,
] extends [never]
    ? Record<string, unknown>
    : Flatten<{
          -readonly [K in keyof NonNullable<QueryByName<Queries, N>["result"]>]: ScalarValue<
              NonNullable<QueryByName<Queries, N>["result"]>[K] & string
          >;
      }>;

/** which page of a paginated query, by number */
export type QueryPagination = {
    /** default and maximum 1000 */
    perPage?: number;
    /** only one of page, after and before */
    page?: number;
    /** the `nextCursor` of another page, for queries with a `sort` */
    after?: string;
    /** the `previousCursor` of another page, for queries with a `sort` */
    before?: string;
};

export type QueryPage<Row> = {
    data: Row[];
    pagination: {
        page: number;
        perPage: number;
        /** how many rows come before the ones of this page */
        offset: number;
        /** the number of rows on all pages together */
        total: number;
        /** null on the last page */
        nextPage: number | null;
        /** null on the first page */
        previousPage: number | null;
        /** for the page after this one, null on the last page and without a `sort` */
        nextCursor: string | null;
        /** for the page before this one, null on the first page and without a `sort` */
        previousCursor: string | null;
    };
};

type HasParams<Queries extends readonly AnyQuery[], N extends string> = [
    keyof QueryParamsOf<Queries, N>,
] extends [never]
    ? false
    : true;

/** the argument after the name of the query, it has the params if the query has some */
export type QueryAllArgs<Queries extends readonly AnyQuery[], N extends string> =
    HasParams<Queries, N> extends true
        ? [options: { params: QueryParamsOf<Queries, N> }]
        : [options?: { params?: undefined }];

export type QueryPaginatedArgs<Queries extends readonly AnyQuery[], N extends string> =
    HasParams<Queries, N> extends true
        ? [options: { params: QueryParamsOf<Queries, N>; pagination?: QueryPagination }]
        : [options?: { params?: undefined; pagination?: QueryPagination }];
