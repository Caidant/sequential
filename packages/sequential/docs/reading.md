---
title: Reading
description: Read rows of projections on the server, with filters, sorting, pagination and includes.
highlight:
  title: "Typed reads, no API to write"
  text: "Filters, sorting, pagination and includes, with types inferred from your schema."
---

For client components, the same reads exist as [hooks](./react.md).

```ts
// one row, or null
const list = await sq.getById(tenantId, caller, "lists", "l1");

// one page, by default the first 1000 rows
const query = {
    filter: { itemCount: { gt: 0 } },
    sort: [{ field: "itemCount" as const, direction: "desc" as const }],
};
const { data, pagination } = await sq.getPaginated(tenantId, caller, "lists", {
    ...query,
    pagination: { perPage: 50 },
});
// pagination: { page: 1, perPage: 50, offset: 0, total: 120, nextCursor: "…", previousCursor: null }

if (pagination.nextCursor) {
    await sq.getPaginated(tenantId, caller, "lists", {
        ...query,
        pagination: { perPage: 50, after: pagination.nextCursor },
    });
}

// every matching row at once, only for small amounts
const all = await sq.getAll(tenantId, caller, "lists", { filter: { itemCount: { gt: 0 } } });
```

## Options

| Option                        | Meaning                                                                   |
| ----------------------------- | ------------------------------------------------------------------------- |
| `filter`, `sort`              | only on fields in the `index` of the projection, see [filters](#filters)  |
| `additionalFilters`           | more filter objects, all of them have to match as well                    |
| `pagination.after` / `before` | `nextCursor` / `previousCursor` of another page, keep `sort` and `filter` |
| `pagination.page`             | jump to a page by number, its cursors continue from there                 |
| `include`                     | resolves [references](#includes) into rows                                |
| `metadata: "all"`             | returns `{ data, metadata: { lastSerial } }` per row                      |

## Filters

All conditions have to match, e.g. `{ done: { eq: false }, rank: { gte: 1, lt: 10 } }`.

| Field                                 | Operators                                  |
| ------------------------------------- | ------------------------------------------ |
| `String`, `ID`, references, files     | `eq` `ne` `in` `notIn` `like` `ilike`      |
| `Int`, `Float`                        | `eq` `ne` `in` `notIn` `gt` `gte` `lt` `lte` |
| `Boolean`                             | `eq` `ne`                                  |
| Objects, arrays                       | `eq` `ne` `contains` `containedBy`         |
| Nullable fields, additionally         | `isNull: true` `isNotNull: true`           |

**A condition without a value is an error**, as it would match every row: `{ ownerId: undefined }`,
`{ ownerId: { eq: undefined } }` and `{ ownerId: {} }` throw. Leave out what you don't want to filter by:

```ts
await sq.getAll(tenantId, caller, "lists", {
    filter: { ...(minItems === undefined ? {} : { itemCount: { gte: minItems } }) },
});
```

`filter: undefined` and `filter: {}` read without a filter.

`like` and `ilike` match anywhere in the value (they add the surrounding `%`). `in` and `notIn` need at
least one value.

## Includes

A reference is an id until it is included. Paths can be nested, also through objects and arrays:

```ts
const order = await sq.getById(tenantId, caller, "orders", "o1", {
    include: ["customer", "items.product"],
});
```

- in an included array, a reference which is `null` or missing is `null`. A required reference
  outside of an array which points to a missing row fails the read
- included rows are looked up once by id and can be the same object in the result. In a
  [command](./publishing.md) they can be newer than the rows referencing them
- the caller needs to be allowed to read them, see [permissions](./permissions.md)

## Pagination

- cursors are not shifted by rows added or deleted elsewhere, so no row is skipped or repeated. A row
  whose sort values change between two pages can be
- only one of `page`, `after` and `before` can be used
- `page`, `offset` and `total` describe the moment of the request, `offset` stays exact
- `perPage` is 1000 by default and at most
- `getAll` loads everything into memory, prefer `getPaginated`. The [hooks](./react.md) get at most
  [`limits.liveReadRows`](./configuration.md) rows
