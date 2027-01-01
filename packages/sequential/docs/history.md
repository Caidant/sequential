---
title: History of a row
description: List the events which have changed a row, with their read permissions.
highlight:
  title: "Why does this row look like this?"
  text: "Ask any row for the events behind it, newest first, also from the archive. Read scopes on events decide who sees which."
---

Set `history: true` on a [projection](./projections.md) and read the events of one of its rows:

```ts
// projection: defineProjection([todoCreated, todoCompleted], { history: true, … })
const { events, next } = await sq.getEvents(tenantId, caller, "todos", "t1", { limit: 50 });
// events: [{ serial: 12, name: "TodoCreated", payloadFields: { … }, createdAt: "2026-01-02T10:00:00Z" }, …]

if (next !== null) {
    await sq.getEvents(tenantId, caller, "todos", "t1", { limit: 50, after: next });
}
```

| Option      | Meaning                                                           |
| ----------- | ----------------------------------------------------------------- |
| `limit`     | events per page, 1 to 1000, default 100                           |
| `after`     | the `next` of the previous page, without it the first page        |
| `direction` | `"desc"` (default) starts with the newest event, `"asc"` with the oldest |

The events are those in `upsert` and `delete` of the projection which named the row. They are ordered by
`serial`, and `payloadFields` is typed like the events you publish. Pages only go forward in their
direction, a new event does not shift them.

Recent events are in Postgres, so the first pages of the default order are fast. Only pages of old
events read [archives](#good-to-know).

In a client component, `useEvents("todos", "t1", { limit: 50 })` returns the same page as a
[live read](./react.md). Another `after` is another subscription.

## Permissions

- the caller needs to be allowed to read the row, else a `PermissionError`. Claim `restrict`ions apply
- an event is only returned with one of its `permissions.read` scopes. Without them, only superusers
  read it. Fields of the projection with own `read` scopes do not apply to the payload of events
- events the caller may not read are left out **after** the page is chosen, so a page can have fewer
  than `limit` events or none. Continue until `next` is `null`

- **only the row as it is now is checked.** If a row moves to someone else, e.g. another owner in a field of
  `restrict`, the new one sees the events from before too, and the old one none. Give events which must
  not be passed on `read` scopes of admins only, or use a new row id for the new owner

```ts
defineEvent({
    name: "TodoCompleted",
    payloadFields: { todoId: "ID" },
    permissions: { publish: ["todos:write"], read: ["todos:audit"] },
});
```

## Good to know

- **Cost:** one small row `(table, row id, serial)` per event and row in the table `projection_row_event`. Reading
  is an index lookup plus one lookup per event by serial
- **Rows which do not exist** have an empty history. After a delete, the events stay and are listed
  again if the id is used again
- **New or changed tables** are filled from all past events by the [deploy](./deploying.md), so a new
  projection with `history` knows its past. Changing `history` needs a new `dataTableName`
- **[Archived](./archiving.md) events:** Postgres keeps one small row per row and archive in
  `projection_row_archive`, and the events of the row per archive move to S3 as
  `<first serial>-<last serial>.rows.json.gz` next to the events. Reading downloads only the archives
  which contain the row, four at a time and only as many as the page needs. The events themselves are
  read with range requests of 100 events each (the archive is a series of gzip members), so a page
  downloads some kilobytes per block instead of whole archives. Old history is still slower than
  recent history. Archives from before this feature are not in `projection_row_archive`, and their events are not listed
- invalidated [personal data](./gdpr.md) is replaced in the returned payloads as everywhere else
