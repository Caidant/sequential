---
title: Installation
description: Set up sequential in a Next.js app.
highlight: false
---

Requires Node.js 22 or newer, Postgres, and Redis for live updates. React is only needed for the hooks.

## Quick start (Next.js)

1. Install the package:

    ```bash
    pnpm add @caidant/sequential
    ```

2. Define the schema and export it as `sq`, in `sequential.ts`:

    ```ts
    import { defineEvent, defineProjection, newSequential } from "@caidant/sequential";

    const itemAdded = defineEvent({
        name: "ItemAdded",
        payloadFields: { listId: "ID", title: "String" },
        permissions: { publish: ["lists:write"] },
    });

    const lists = defineProjection([itemAdded], {
        name: "lists",
        dataTableName: "lists",
        fields: { itemCount: "Int" },
        index: ["itemCount"],
        upsert: { ItemAdded: "listId" },
        permissions: { read: ["lists:read"] },
        logic: (_, current) => ({ itemCount: (current?.itemCount ?? 0) + 1 }),
    });

    export const sq = newSequential([itemAdded], [lists], [], {
        database: { url: process.env.DATABASE_URL },
        redis: { url: process.env.REDIS_URL },
        auth: { jwtSecret: process.env.JWT_SECRET },
        secrets: {
            deploy: process.env.DEPLOY_SECRET,
            webhook: process.env.WEBHOOK_SECRET,
            cron: process.env.CRON_SECRET,
        },
        deployments: { id: process.env.VERCEL_DEPLOYMENT_ID },
    });
    ```

    The arguments are events, projections, [queries](./queries.md) and the
    [configuration](./configuration.md).

3. Wrap `next.config.ts`:

    ```ts
    import { withSequential } from "@caidant/sequential/next";

    export default withSequential(nextConfig, { sequential: "./sequential" });
    ```

4. After every deploy of the app, [deploy and promote](./deploying.md) the schema, e.g. in the pipeline.
5. [Publish](./publishing.md), [read](./reading.md) and use the [hooks](./react.md).
6. Go through the [security checklist](./security.md) before going live.

## What `withSequential` does

It applies `withWorkflow`, keeps `pg` and redis out of the bundle and writes these files to
`app/.well-known/sequential/` (`src/app` if present) on every start, ignored by git. Don't edit them
and don't write these routes yourself:

| Route                           | Purpose                                                      |
| ------------------------------- | ------------------------------------------------------------ |
| `event`                         | webhook which receives events of other deployments           |
| `subscribe`                     | live reads for the [hooks](./react.md)                       |
| `deploy`, `promote`, `rollback` | [deploying](./deploying.md)                                  |
| `cleanup`                       | [auto rollback](./deploying.md#auto-rollback) of old deployments |
| `archive`                       | [archiving](./archiving.md) of old events                    |
| `files`                         | uploads and downloads of [files](./files.md)                 |
| `cleanup-files`                 | deletes [unused files](./files.md#unused-files)              |
| `applyEvents.ts`                | workflow which fills new tables                              |

## Set up your coding agent

These docs are part of the package, in `node_modules/@caidant/sequential/docs/`, so they always match
the installed version. Add this to the `AGENTS.md` (or `CLAUDE.md`) of your project:

```md
# Sequential

This project uses `@caidant/sequential`, which is not part of your training data. Before you write or
change code which uses it, read `node_modules/@caidant/sequential/docs/index.md` and the pages it
points to for your task. Always read `node_modules/@caidant/sequential/docs/best-practices.md`.
```
