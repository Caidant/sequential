---
title: How it works
description: The event loop, from publishing an event to a component which updates.
highlight: false
---

## The loop

```
  publishEvent / command
           │  1. check the publish scopes of the event
           ▼
    ┌─────────────┐
    │  event log  │  2. append the event
    └──────┬──────┘
           │  3. for every projection which handles it: logic(event, row) → row
           ▼
    ┌─────────────┐
    │ projections │  4. written in the same transaction as the event
    └──────┬──────┘
           │  5. changed rows are announced through Redis
           ▼
  reads, queries, hooks   6. check the read scopes and claims of the caller
```

Publishing is synchronous: once `publishEvent` or `command` resolves, every read sees the result. There
is no eventual consistency to wait for.

## Concepts

| Concept    | What it is                                                                       |
| ---------- | -------------------------------------------------------------------------------- |
| Event      | A named fact with a typed payload, like `ItemAdded`. Never changed or deleted¹   |
| Projection | A table of rows with an `id`, computed by `logic` from the events it handles     |
| Query      | Read-only SQL on the tables of projections                                       |
| Command    | A transaction which reads, decides and publishes                                 |
| Tenant     | An isolated dataset with its own database, created on its first publish          |
| Caller     | Who acts: scopes, claims and whether they are a superuser                        |
| Deployment | One version of the schema. Several run side by side until one is promoted        |

¹ The only exception is the replacement of [personal data](./gdpr.md).

## What follows from it

- **There is no update or delete call.** To change data, publish an event which a projection handles.
  To remove a row, publish an event which is in the `delete` of the projection
- **Projections can be rebuilt.** A new or changed projection gets a new table, which a
  [deploy](./deploying.md) fills from all past events
- **Events are forever.** Name and shape them carefully, they can only change in
  [compatible ways](./events.md#changing-an-event)
- **`logic` runs again on a rebuild**, possibly years later. It has to be
  [deterministic](./projections.md#logic)
