---
title: Queries
description: Typed, read-only SQL on projections, for joins and aggregates.
highlight:
  title: "SQL when you need it"
  text: "Joins and aggregates as typed, read-only SQL on your own tables in Postgres."
---

For what the reads cannot do, e.g. joins and aggregates. A query is read-only SQL on the data tables of
the projections it reads. The types check the tables, the keywords (upper case), that nothing is
written and that the `$name` placeholders and `params` match:

```ts
import { defineQuery } from "@caidant/sequential";

const bigLists = defineQuery([lists], {
    name: "bigLists",
    projections: ["lists"], // the only tables the sql may use, besides its own CTEs
    sql: "SELECT id, itemCount FROM lists WHERE itemCount > $minItems ORDER BY itemCount DESC;",
    params: { minItems: "Int" },
    result: { id: "ID", itemCount: "Int" },
    sort: [{ field: "itemCount", direction: "desc" }, { field: "id" }], // the last one is unique
    permissions: {
        read: ["lists:read"],
        restrict: [{ claim: "org.ids", matchesField: "id" }], // as for projections
    },
});

export const sq = newSequential([itemAdded], [lists], [bigLists]);

// all rows: { id: string; itemCount: number }[]
const rows = await sq.queryAll(tenantId, caller, "bigLists", { params: { minItems: 10 } });

// one page, counted after the `restrict` of the query
const { data, pagination } = await sq.queryPaginated(tenantId, caller, "bigLists", {
    params: { minItems: 10 },
    pagination: { perPage: 50 },
});
// pagination: { page: 1, perPage: 50, offset: 0, total: 120, nextPage: 2, previousPage: null,
//               nextCursor: "…", previousCursor: null }

await sq.queryPaginated(tenantId, caller, "bigLists", {
    params: { minItems: 10 },
    pagination: { perPage: 50, after: pagination.nextCursor }, // or `page`, or `before`
});
```

Queries always return lists, there is no `queryById`. The `params` are left out for queries without.

| Option        | Meaning                                                                                                                            |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `params`      | types of the `$name` placeholders, as for fields. Values are bound, never inserted                                                 |
| `result`      | the columns of the rows. Others are dropped, `Int` and `Float` become numbers. Without it, the rows are what Postgres returns      |
| `sort`        | the order of the rows by columns of `result`, the last one has to be unique. It is applied after the sql, and is what cursors need |
| `permissions` | `read` scopes of the caller (none means only superusers), `restrict` by [claims](./permissions.md#restricting-rows-by-claims), or `unrestricted: true`. `exposedFields`, see below |

- `$name` can be used several times. A param of a `…|Null` type can be left out, it is `null` then. Others
  are required, as are the right types. Positional params (`$1`) and `$$` quoting are not supported
- the **permissions of the projections do not apply**: not their `read` scopes, the ones of fields and
  `restrict`. Only the ones of the query decide, so don't select what a caller must not see
- a query with `read` scopes on a projection with a `restrict` needs its own `restrict`, or
  `unrestricted: true` if everyone with the scopes may see all of its rows, e.g. a total. Deploying
  rejects it otherwise
- a query which uses a [field with own `read` scopes](./permissions.md) may only have `read` scopes which can
  read the field, else deploying rejects it. Every use counts: in the result, in a `*`, in a condition, in an
  aggregate, and a column with a nested field which has own scopes. If all callers may know what the query
  tells about the field, list it: `exposedFields: ["users.salary"]`, or `"users.address.street"` for a nested one
- `restrict` works as [for projections](./permissions.md#restricting-rows-by-claims), with a scalar column of `result`
  as `matchesField`. It limits the rows which the sql returns, so it is applied before the
  pagination and the `total`. Anything inside of the sql, like a `LIMIT`, is applied before it: a
  restricted caller can get fewer rows than the limit. A column which is used by it must not be
  quoted with capitals in the sql (`AS "orgId"`), as Postgres would keep them. Don't end the sql with
  a comment after its `;`
- `result` columns are matched by name, also in lower case (Postgres lowercases `AS itemCount`). A
  missing column, or a `null` in one which is not `…|Null`, fails the query
- `sort` orders the rows of `queryAll` and of the pages, whatever the sql does. Without it the order of the
  sql is used, which needs an `ORDER BY` with a unique column to be stable, and the cursors are `null`
- pages work as [for projections](./reading.md): by `page`, or relative to the `nextCursor` /
  `previousCursor` of another page (`after` / `before`, only one of the three), with at most 1000 rows. Cursors are not
  shifted by rows added or deleted elsewhere. They belong to their query. As for projections, `page`,
  `offset` and `total` describe the moment of the request
- a column of `sort` is used unquoted, like the one of a `restrict`
- it runs in a read-only transaction and is cancelled after 10 seconds. `queryAll` has no limit of
  rows, prefer `queryPaginated`
- in a `command` they are `queryAll(name, options)` and `queryPaginated(name, options)`, and see what
  was published before in it
- deploying rejects queries with an unknown projection, a duplicate name, invalid scopes, or
  `params` which do not match the placeholders of the sql, or a `restrict` of something else than a
  scalar column of `result`. Postgres then plans every query (also the way it is run with `restrict`)
  against empty copies of the tables (temporary, no tenant needed), so syntax errors and unknown
  tables or columns fail the deploy, not the first call. The other `result` columns are not checked
