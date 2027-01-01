---
title: Cron jobs and storage
description: The scheduled jobs and the layout of the data in S3.
highlight: false
---

## Cron jobs

Call the routes of the features you use on a schedule, with `secrets.deploy` or `secrets.cron` as
Bearer token:

| Route           | Does                                         | Suggested schedule |
| --------------- | -------------------------------------------- | ------------------ |
| `cleanup`       | [rolls back](./deploying.md#auto-rollback) old deployments | hourly             |
| `archive`       | [archives](./archiving.md) old events     | daily              |
| `cleanup-files` | deletes [unused files](./files.md#unused-files)        | daily              |

On Vercel, pass the variable `CRON_SECRET` as `secrets.cron` (Vercel Cron sends it) and add to
`vercel.json`:

```json
{
    "crons": [
        { "path": "/.well-known/sequential/cleanup", "schedule": "0 * * * *" },
        { "path": "/.well-known/sequential/archive", "schedule": "0 3 * * *" },
        { "path": "/.well-known/sequential/cleanup-files", "schedule": "0 4 * * *" }
    ]
}
```

## Storage layout

Everything in S3 is grouped by tenant, for [files](./files.md) and [archived events](./archiving.md):

```
<prefix><tenantId>/
├── events/   archived events
└── files/    uploaded files, and the chunks of running uploads in files/uploads/
```

To remove the data of a tenant, delete `<prefix><tenantId>/` (in both buckets, if files have their own).
End a `prefix` with `/`.
