---
title: Personal data (GDPR)
description: Mark personal data and invalidate it on request.
highlight:
  title: "Ready for deletion requests"
  text: "Mark personal data once and replace it on request, in the tables and in the event history."
---

Events declare which of their fields are personal and whose they are, projections what their fields
show once that data is invalidated. Both fallbacks are typed by their field:

```ts
const userRenamed = defineEvent({
    name: "UserRenamed",
    payloadFields: { userId: "ID", teamId: "ID", name: "String" },
    gdpr: { name: { owner: "userId", fallback: "" } },
});

const users = defineProjection([userRenamed], {
    // …
    fields: { name: "String" },
    upsert: { UserRenamed: "userId" },
    gdpr: { name: "Deleted user" },
    permissions: { read: ["users:read"], invalidate: ["gdpr"] },
});

const teams = defineProjection([userRenamed], {
    // …
    fields: { memberNames: { elementType: "String" } },
    upsert: { UserRenamed: "teamId" },
    gdpr: { memberNames: [] },
});

await sq.invalidate(tenantId, caller, "users", "u1");
```

The call above, in one transaction and without a way back:

| What                                             | Before             | After            |
| ------------------------------------------------ | ------------------ | ---------------- |
| `name` in every `UserRenamed` of `u1`            | `"Alice"`          | `""`             |
| `users` → `u1` → `name`                          | `"Alice"`          | `"Deleted user"` |
| `teams` → rows with these events → `memberNames` | `["Alice", "Bob"]` | `[]`             |

- other fields, other events and everything published afterwards stay as they are
- a gdpr field of a projection is replaced as a whole, in every row an invalidated event was applied
  to, also in the tables of other deployments (with their fallbacks)
- an event `$sequential.invalidated` without personal data is appended, so tables which are filled
  later end up with the same fallbacks
- deleted rows can be invalidated too
- it needs a scope of `permissions.invalidate` (none means only superusers), and the row has to match
  the [`restrict`](./permissions.md#restricting-rows-by-claims) of the projection
- it waits for running publishes and commands of the tenant and pauses new ones until it is done, so
  don't call it inside of a `command`
- it fails while the table of the projection is still being filled by a deployment
- [archived](./archiving.md) events are replaced in S3 right after the transaction, before
  `invalidate` returns. If S3 fails, the call still succeeds and nobody gets the old values from
  sequential anymore, but **they stay in the bucket until a run of the archive job succeeds**

Deploying rejects:

- a projection which uses an event with gdpr fields and has no `gdpr` setting
- an `owner` which is not an `"ID"` field of the event, or by which no projection maps the event in
  `upsert` or `delete` (nobody could invalidate it)
- unknown fields, and fallbacks which do not match the type of their field
- changed `gdpr` settings, of the projection or of its events, without a new `dataTableName`: only a
  table which is filled again knows all events with personal data

What it does not cover:

- only the events of the row it is called for are found. If several projections are keyed by the same
  id and handle different events (`users` and `profiles` by `userId`), invalidate each of them
- unmarked fields, also ones a projection derives from personal data, like `initials`
- personal data which your code copies into another event, unless it is marked there too
- copies outside of the event tables, the archives and the data tables: backups, the WAL and dead
  rows until Postgres vacuums them, old versions of objects in a versioned bucket, logs, other systems
