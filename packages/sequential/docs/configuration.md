---
title: Configuration
description: All settings of newSequential.
highlight: false
---

Settings are the fourth argument of `newSequential`. No environment variables are read, pass in the
ones you use:

```ts
export const sq = newSequential([itemAdded], [lists], [], {
    database: { url: process.env.DATABASE_URL },
    redis: { url: process.env.REDIS_URL },
    auth: { jwtSecret: process.env.JWT_SECRET },
    secrets: {
        deploy: process.env.DEPLOY_SECRET,
        webhook: process.env.WEBHOOK_SECRET,
        cron: process.env.CRON_SECRET,
    },
    deployments: { id: process.env.VERCEL_DEPLOYMENT_ID, maxAgeHours: 72 },
});
```

Every value of `secrets`, and `auth.jwtSecret`, has to be at least 32 characters long. Deploying fails otherwise.
Use a different random one for each, e.g. of `openssl rand -base64 32`.

| Setting                   | Purpose                                                                                                |
| ------------------------- | ------------------------------------------------------------------------------------------------------ |
| `database.url`            | Postgres, without the database name. With `NODE_ENV=development` it defaults to the `compose.yaml` one |
| `redis.url`               | live updates of the hooks                                                                              |
| `redis.token`             | token for Upstash http                                                                                 |
| `auth.jwtSecret`          | verifies the JWT of the hooks, at least 32 characters. This or `auth.jwksUrl` is required              |
| `auth.jwksUrl`            | verifies the JWT of the hooks, this or `auth.jwtSecret` is required                                    |
| `auth.issuer`             | only accept tokens with this `iss`, or one of a list. Set it with `auth.jwksUrl`, see [authentication](./react.md#authentication) |
| `auth.audience`           | the same for `aud`                                                                                     |
| `auth.cookie`             | cookie of the JWT, default `sequential-token`                                                          |
| `secrets.webhook`         | protects the event webhook, same in all deployments. [How to change it](./deploying.md#changing-secretswebhook) |
| `secrets.deploy`          | protects deploy, promote, rollback, the cleanups and archive                                           |
| `secrets.cron`            | optional: may also call the cleanups and the archive                                                   |
| `secrets.files`           | signs the urls of [files](./files.md)                                                                      |
| `deployments.id`          | [id of the deployment](./deploying.md)                                                                     |
| `deployments.maxAgeHours` | optional: [auto rollback](./deploying.md#auto-rollback)                                                              |
| `limits.liveReadRows`     | rows of a live `getAll` or `queryAll`, default 10000. With more it fails, use a paginated one          |
| `limits.liveReadsPerUser` | open live reads per user (claim `sub`) and running process, default 200. Others get a 429. Callers without `sub` are not limited |
| `archive`                 | optional: [archiving events](./archiving.md)                                                        |
| `files`                   | optional: [files](./files.md)                                                                              |
