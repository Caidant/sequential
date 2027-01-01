---
title: Projections
description: Define the tables which are derived from events and read by your app.
highlight:
  title: "New views of old data"
  text: "Tables are computed from events. Need a new shape a year from now? Define it, and it is filled from everything that already happened."
---

```ts
import { defineProjection } from "@caidant/sequential";

export const todos = defineProjection([todoCreated, todoCompleted, todoDeleted], {
    name: "todos",
    dataTableName: "todos_v1",
    fields: {
        title: "String",
        done: "Boolean",
        assignee: { projection: "users", nullable: true },
    },
    index: ["done", "title"],
    upsert: { TodoCreated: "todoId", TodoCompleted: "todoId" },
    delete: { TodoDeleted: "todoId" },
    permissions: { read: ["todos:read"] },
    logic: (event, current) => {
        switch (event.name) {
            case "TodoCreated":
                return {
                    title: event.payloadFields.title,
                    done: false,
                    assignee: event.payloadFields.assigneeId,
                };
            case "TodoCompleted":
                return { ...current!, done: true };
            default:
                return current!;
        }
    },
});
```

The first argument are the events it can handle, which types `upsert`, `delete` and `logic`.

| Option          | Meaning                                                                               |
| --------------- | ------------------------------------------------------------------------------------- |
| `name`          | what reads and references use                                                         |
| `dataTableName` | the Postgres table, letters, numbers and `_`. [New for every change](#changing-a-projection) |
| `fields`        | the columns, see below. Every row also has an `id`, don't declare it                  |
| `index`         | the fields which can be [filtered and sorted by](./reading.md#filters)                |
| `upsert`        | event name → the payload field with the id of the row to create or update             |
| `delete`        | event name → the payload field with the id of the row to delete                       |
| `logic`         | computes the row, see below                                                           |
| `history`       | `true` keeps [which events changed each row](./history.md). Default `false`           |
| `permissions`   | [who reads what](./permissions.md). Without, only superusers read                     |
| `gdpr`          | the values of fields after [personal data is invalidated](./gdpr.md)                  |

## Field types

| Type      | Definition                                        | In `logic`     | In reads                              |
| --------- | ------------------------------------------------- | -------------- | ------------------------------------- |
| Scalar    | `"String"`, `"ID"`, `"Int"`, `"Float"`, `"Boolean"` | the value    | the value                             |
| Null      | `"String\|Null"`, else `nullable: true`           | or `null`      | or `null`                             |
| Object    | `{ data: { city: "String" } }`                    | the object     | the object                            |
| Array     | `{ elementType: "String" }`                       | the array      | the array                             |
| Reference | `{ projection: "users" }`                         | the id         | the id, or the row with an [`include`](./reading.md#includes) |
| File      | `"File"`, `"File\|Null"`                          | the id         | [the file](./files.md), or `null`     |

There is no `Undefined` in projections. `last_serial` is reserved as a field name.

## Indexes

- `index: ["done", "title"]` creates one index per field
- `index: [["done", "title"]]` creates a composite index
- objects and arrays get a GIN index, and cannot be part of a composite one

## Logic

`logic(event, current)` returns the complete row after the event. `current` is `null` if the row does
not exist yet. It is not called for events in `delete`.

- return **all** fields, spread `current` to keep the others. A field which is left out becomes `null`
- it has to be **pure and deterministic**: no `Date.now()`, `Math.random()`, `crypto.randomUUID()`,
  network or database access. A rebuild has to produce the same rows. Put times and generated values
  into the event when it is published
- it only sees its own row. Data of other rows is a [reference](#field-types), a [query](./queries.md),
  or part of the event
- one event can change several projections, but at most the rows named by their `upsert` and `delete`

## Changing a projection

A table belongs to one version of its projection. **Give the projection a new `dataTableName`** (e.g.
`todos_v2`) whenever you change its `fields`, `logic`, `upsert`, `delete`, `index` or `gdpr`. The
[deploy](./deploying.md) creates the table and fills it from the past events, while the old deployment
keeps serving the old one.

- the deploy rejects a reused name after a change of `fields` (also nested ones, their order does not
  matter), `logic`, `upsert`, `delete`, `index` or `gdpr`
- it **cannot detect** a change of a helper function which `logic` calls. The old table would be
  reused, so rename it yourself
- `permissions` can change without a new table
- `history` needs a new table too, as only a new one is filled with the past
