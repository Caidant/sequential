---
title: Installation
description: Set up sequential in a Next.js app.
highlight: false
---

Requires Node.js 22 or newer and these services. React is only needed for the hooks.

| Service                            | Used for                                                                 |
| ---------------------------------- | ------------------------------------------------------------------------ |
| Postgres                           | events and projections                                                   |
| Redis, or Upstash                  | live updates of the hooks                                                |
| S3, or a storage compatible with it | [archived events](./archiving.md) and uploaded [files](./files.md)      |

**Set up S3 from the start.** An app starts without it, but events are never deleted: without archiving, the
event table of every tenant only grows, and uploading files fails.

## Quick start (Next.js)

1. Start the services, locally e.g. with this `compose.yaml` and `docker compose up -d --wait`:

    ```yaml
    services:
        postgres:
            image: postgres:17
            environment:
                POSTGRES_PASSWORD: change-me
            ports: ["127.0.0.1:5432:5432"]
            volumes: ["postgres:/var/lib/postgresql/data"]
            healthcheck:
                test: ["CMD", "pg_isready", "-U", "postgres", "-h", "127.0.0.1"]
                interval: 1s
                retries: 30
        redis:
            image: redis:7
            ports: ["127.0.0.1:6379:6379"]
        s3:
            image: chrislusf/seaweedfs:4.59
            command: ["mini", "-dir=/data", "-bucket=sequential", "-admin.ui=false", "-webdav=false"]
            environment:
                AWS_ACCESS_KEY_ID: sequential
                AWS_SECRET_ACCESS_KEY: change-me
            ports: ["127.0.0.1:9000:8333"]
            volumes: ["s3:/data"]
            healthcheck:
                test: ["CMD", "wget", "--spider", "-q", "http://127.0.0.1:8333/healthz"]
                interval: 1s
                retries: 60
    volumes:
        postgres:
        s3:
    ```

    The environment variables of the example below for it, in `.env.local`:

    ```ini
    DATABASE_URL=postgresql://postgres:change-me@localhost:5432
    REDIS_URL=redis://localhost:6379
    S3_BUCKET=sequential
    S3_REGION=us-east-1
    S3_ACCESS_KEY_ID=sequential
    S3_SECRET_ACCESS_KEY=change-me
    S3_ENDPOINT=http://localhost:9000
    # each another random value, e.g. of `openssl rand -base64 32`
    JWT_SECRET=
    DEPLOY_SECRET=
    WEBHOOK_SECRET=
    CRON_SECRET=
    ```

2. Install the package:

    ```bash
    pnpm add @caidant/sequential
    ```

3. Define the schema and export it as `sq`, in `sequential.ts`:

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
        archive: {
            olderThanDays: 365,
            batchSize: 10_000,
            s3: {
                bucket: process.env.S3_BUCKET,
                region: process.env.S3_REGION,
                accessKeyId: process.env.S3_ACCESS_KEY_ID,
                secretAccessKey: process.env.S3_SECRET_ACCESS_KEY,
                endpoint: process.env.S3_ENDPOINT, // leave it empty for AWS
            },
        },
    });
    ```

    The arguments are events, projections, [queries](./queries.md) and the
    [configuration](./configuration.md).

4. Wrap `next.config.ts`:

    ```ts
    import { withSequential } from "@caidant/sequential/next";

    export default withSequential(nextConfig, { sequential: "./sequential" });
    ```

5. After every deploy of the app, [deploy and promote](./deploying.md) the schema, e.g. in the pipeline.
6. Call the `archive` route daily, as a [cron job](./operations.md#cron-jobs). Without it, nothing is archived.
7. [Publish](./publishing.md), [read](./reading.md) and use the [hooks](./react.md).
8. Go through the [security checklist](./security.md) before going live.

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
