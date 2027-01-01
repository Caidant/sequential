---
title: Permissions
description: Scopes for events, projections and fields, and row restrictions by JWT claims.
highlight:
  title: "Permissions in the data layer"
  text: "Scopes per event, table and field, plus row restrictions from JWT claims. Enforced on every read, including live ones."
---

Events declare which scopes may `publish` and `read` them (in the [history of a row](./history.md)), projections which scopes may `read` their rows and
[`invalidate`](./gdpr.md) their personal data. Fields
can have their own `read` scopes, also nested ones inside of objects and arrays:

```ts
const userChanged = defineEvent({
    name: "UserChanged",
    payloadFields: { userId: "ID", name: "String", salary: "Int" },
    permissions: { publish: ["hr"] },
});

const users = defineProjection([userChanged], {
    // …
    fields: {
        name: "String",
        salary: "Int",
        address: { data: { city: "String", street: "String" } },
    },
    permissions: {
        read: ["staff"],
        fields: {
            salary: { read: ["payroll"] },
            "address.street": { read: ["hr"] },
        },
    },
});
```

A caller needs at least one of the listed scopes. Nothing listed means only superusers, who can do
everything. Deploying rejects unknown permissions and fields. Changing permissions needs no new data
table.

- **Publishing:** `publishEvent`, also in `command`, throws a `PermissionError` and stores nothing
  without a `publish` scope of the event. The scopes of the publishing deployment apply, webhooks do
  not check them again
- **Event history:** `getEvents` needs the row to be readable and leaves out events without one of their
  `read` scopes
- **Fields:** a field with own permissions ignores those of the projection and of its parents.
  Others use the closest parent which has some, else those of the projection
- **Queries:** the permissions of fields don't apply to [queries](./queries.md). Deploying rejects one which uses a
  field its callers may not read, unless it is listed in `exposedFields`
- **Rows:** readable with the `read` scope of the projection or of at least one of its fields
- **Results:** fields the caller may not read are missing, their types are optional
- **Errors:** a `PermissionError` without access to the projection, when including a reference which
  is not readable, and when filtering or sorting by a field which is not completely readable

## Restricting rows by claims

`restrict` limits the rows a caller gets to the ones which match the claims of the JWT (`caller.claims`),
e.g. only the data of their organizations:

```ts
const projects = defineProjection([projectChanged], {
    // …
    fields: { orgId: "ID", memberIds: { elementType: "ID" }, company: { projection: "companies" } },
    permissions: {
        read: ["projects:read"],
        restrict: [
            { claim: "org.ids", matchesField: "orgId" }, // JWT: { "org": { "ids": ["o1", "o2"] } }
            { claim: "sub", matchesField: "memberIds" },
        ],
    },
});
```

| Field of the projection        | Claim                 | A row matches if                         |
| ------------------------------ | --------------------- | ---------------------------------------- |
| scalar, reference or `id`      | single value or array | the field equals (one of) the value(s)   |
| array of scalars or references | single value or array | the array contains (one of) the value(s) |

- `claim` is a path in the claims, separated by dots. All restrictions have to match
- a missing claim, or one without values of the type of the field, matches no row. Others are ignored
- superusers are not restricted. Scopes still apply, `restrict` only narrows the rows down
- it applies to everything: `getById` (`null` for a row which does not match), pages and their `total`,
  `getAll`, reads of a `command` and subscriptions, also for the rows of an `include`
- an included reference which the caller may not access is `null` if it is nullable or inside of an
  array. If it is required, the row which has it is treated as not found: `getById` returns `null`, lists
  and pages do not contain it, and `total` and the cursors do not count it. The database does that, also
  for required references further down the `include` path and inside of objects. Without the `include`,
  the row is returned, as the reference is only an id
- a required reference to a record which does not exist still fails the read
- deploying rejects a `restrict` of another field than a scalar, a reference or an array of them
- it does not apply to [queries](./queries.md). They are restricted the same way, by the scalar columns of their
  `result`, and deploying rejects one which reads a restricted projection without it
