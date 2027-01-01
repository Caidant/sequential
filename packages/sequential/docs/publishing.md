---
title: Publishing and commands
description: Write data with events, and decide what to write based on current data.
highlight:
  title: "Writes without race conditions"
  text: "Commands read current data, decide and publish in one transaction. Reads see the result as soon as the call returns."
---

The tenant is created on first use. `caller` is who acts, taken from the session:

```ts
const caller = { scopes: ["lists:read", "lists:write"] }; // or { superuser: true }

await sq.publishEvent(tenantId, caller, {
    name: "ItemAdded",
    payloadFields: { listId: "l1", title: "Milk" },
});
```

Without a [`publish` scope](./permissions.md) of the event it throws a `PermissionError` and stores
nothing.

If the tenant id comes from someone who is not logged in (a subdomain, a form), check it first, so
that they cannot create databases:

```ts
if (!(await sq.tenantExists(tenantId))) {
    throw new Error("unknown tenant");
}
```

## Commands

If what you publish depends on current data, use `command`. It reads and publishes in one transaction:

```ts
await sq.command(tenantId, caller, async ({ getById, publishEvent }) => {
    const list = await getById("lists", "l1");

    if ((list?.itemCount ?? 0) < 10) {
        await publishEvent({ name: "ItemAdded", payloadFields: { listId: "l1", title: "Milk" } });
    }
});
```

- the callback gets `publishEvent`, `lock`, `getById`, `getPaginated`, `getAll`, `queryAll` and
  `queryPaginated`, without tenant and caller. They see what was published before in the command
- if it throws, nothing of it is stored. `command` resolves with what the callback returns
- use the functions of the callback, not the ones of `sq`, which are outside of the transaction

## Locks

| In a command                                                    | Locks                                    |
| --------------------------------------------------------------- | ---------------------------------------- |
| `getById`                                                       | the row, before reading it, also if none |
| `publishEvent`                                                  | the rows which the event changes         |
| `lock(name)`                                                    | the name, for all commands of the tenant |
| `getPaginated`, `getAll`, [queries](./queries.md)               | **nothing**                              |
| rows of an `include`, their ids are only known after            | **nothing**                              |

All locks are held until the command ends and then released automatically, also if it fails. Take
them in the same order in every command: if two wait for each other, Postgres fails one of them with
`deadlock detected`. Outside of a command, [reads](./reading.md) lock nothing and don't wait for locks.

**Changing data based on a list, a query or an included row can lead to consistency issues**, as
others can change them meanwhile. Read the row with `getById`, or take a `lock` first, with the same
name in every command which could interfere:

```ts
await sq.command(tenantId, caller, async ({ lock, getAll, publishEvent }) => {
    await lock("create-list");

    if ((await getAll("lists")).length < 5) {
        await publishEvent({ name: "ItemAdded", payloadFields: { listId: "l5", title: "Milk" } });
    }
});
```

## Reacting to changes

If Redis is [configured](./configuration.md), changed rows are published to the channel
`sequential:projection:<tenantId>`. In the UI, use the [hooks](./react.md) instead.
