---
title: Best practices
description: Rules for secure, correct and maintainable code with sequential. Coding agents should always read this page.
highlight: false
---

## Security

Go through the [checklist](./security.md) before going live.

- **Take `tenantId` and `caller` from the verified session**, never from a request body, query param,
  form field or an argument of a server action. Whoever controls them controls the data. Ids with
  anything but letters, numbers, `_` and `-`, or more than 60 characters, never reach the
  database: `tenantExists` answers false, everything else throws
- **Never pass `{ superuser: true }` while handling a user request.** It skips all scopes and
  `restrict`. It is for trusted code without a user, like scripts and jobs
- **Authorize the ids in a write.** `publish` scopes allow an event, they don't check which rows it
  touches and `restrict` does not apply to publishing. Read the row as the caller first:

    ```ts
    await sq.command(tenantId, caller, async ({ getById, publishEvent }) => {
        // null if it does not exist, or if the claims of the caller don't allow it
        if (!(await getById("projects", projectId))) {
            throw new Error("project not found");
        }

        await publishEvent({ name: "ProjectRenamed", payloadFields: { projectId, name } });
    });
    ```

- **Everything a caller can read, their browser can read.** The `subscribe` route serves any read and
  query which the JWT permits, not only the ones your UI makes. Hiding a field in a component protects
  nothing, give it [`permissions.fields`](./permissions.md) or `restrict`
- **A query is its own permission boundary.** The permissions of the projections don't apply to it.
  Give it `read` scopes and a `restrict`, and select only what every allowed caller may see. Use
  [`unrestricted: true`](./queries.md) and
  `exposedFields` only for results which don't reveal single rows, like a total or an average
- **Pass values to queries as `params`**, never build the `sql` from strings
- **Use `restrict`, not a `filter`, to limit what a user may see.** A filter is chosen by the caller, in
  hooks by the browser
- **Validate input before publishing it.** Events are typed, but lengths, formats and business rules
  are yours to check, and an event cannot be taken back
- **Mark personal data with [`gdpr`](./gdpr.md) when you add the field**, and keep it out of ids, event
  names and unmarked fields
- **Upload files with [`scopes`](./files.md#who-can-see-a-file).** `public: true` is for what everyone may see,
  like a logo: whoever gets the url can open the file, forever and without login
- **Use a different random value of at least 32 characters for each of the `secrets`** and `auth.jwtSecret`, from environment variables, and never
  import them or `sq` into client code. Client components import `sq` with `import type` only

## Correctness

- **Keep [`logic`](./projections.md#logic) pure.** Generate ids and timestamps before publishing and put
  them into the payload
- **Check and write in one [`command`](./publishing.md#commands).** A read with `sq.getById` followed by
  `sq.publishEvent` is a race condition
- **Lists, queries and included rows are not locked** in a command. Take a `lock(name)` if the decision
  depends on them
- **Run side effects after the command resolved.** Emails, payments or API calls inside of it happen
  even if the transaction fails afterwards, and keep its locks waiting
- **Never call `sq.invalidate` inside of a command**
- **Rename the `dataTableName` with every [change of a projection](./projections.md#changing-a-projection)**
- **Only change events in [compatible ways](./events.md#changing-an-event)**

## Clean code

- One `sequential.ts` which calls `newSequential` and exports `sq`. Split events, projections and
  queries into modules per domain once it grows
- Name events in the past tense after what happened in the domain (`InvoicePaid`), not after the write
  (`InvoiceUpdated`). Several small events are easier to handle than one with many optional fields
- Model a projection after a view of the app. A second projection is cheaper than joining or
  reshaping on every read
- Let the types flow from the schema. Don't declare row or payload types by hand and don't cast
  results, a type error here is usually a real one
- Wrap writes in domain functions (`renameProject(session, id, name)`) which build the caller and the
  command, instead of publishing from components or route handlers

## Efficiency

- Set up [archiving](./archiving.md) to S3 before going live, with its cron job. Events are never deleted, so
  without it the event table only grows
- `getPaginated` / `usePaginated` for anything which can grow, `getAll` only for small sets
- Filter and sort in the read, with the fields in the `index`, not in JavaScript
- Resolve references with one `include` instead of a `getById` per row
- Aggregate in a projection (a counter) or a [query](./queries.md), not by loading rows
- Keep commands short: everything which waits for their rows waits for them
- Use `skipToken` for a hook whose id or params are not known yet
