---
title: Archiving events
description: Move old events from Postgres to S3.
highlight:
  title: "History that stays affordable"
  text: "Old events move to S3, so the event table stays small without losing anything."
---

Moves old events from Postgres to S3 (or a compatible storage). They are still part of the event log:
new deployments fill their tables from the archives, and [invalidating](./gdpr.md) also
changes them.

Part of the default setup of the [installation](./installation.md), as events are never deleted: without
archiving, the event table of every tenant only grows.

1. Add the [configuration](./configuration.md):

    ```ts
    archive: {
        olderThanDays: 365,
        batchSize: 10_000, // events per archive
        s3: {
            bucket: process.env.S3_BUCKET,
            region: process.env.S3_REGION,
            accessKeyId: process.env.S3_ACCESS_KEY_ID,
            secretAccessKey: process.env.S3_SECRET_ACCESS_KEY,
            // endpoint: "https://…", for other storages than AWS, addressed path style
            // prefix: "my-app/", if the bucket is shared
        },
    },
    ```

2. Add the `archive` [cron job](./operations.md#cron-jobs).

Before enabling it:

- **all deployments which are not superseded have to run a version of sequential with archiving**.
  Older ones only know the events in Postgres
- **S3 becomes the only copy of archived events.** No lifecycle rule may delete them, and they belong
  into your backups
- **disable bucket versioning**, or expire old versions. They would keep invalidated personal data
- the credentials need `s3:GetObject` and `s3:PutObject`

How a run works, per tenant:

- the rows of the [history of a row](./history.md) which belong to the events move with them, as
  `<first serial>-<last serial>.rows.json.gz` next to the archive, if there are any. Postgres only
  keeps which row has events in which archive. A table which is filled later for old events keeps its
  rows in Postgres
- an archive is the oldest `batchSize` events, as gzipped JSON lines in blocks of 100 events (gzip
  members, which together are one valid gzip file), in
  `<prefix><tenantId>/events/<first serial>-<last serial>.jsonl.gz`
- it is only written once there are `batchSize` events and **all** of them are older than
  `olderThanDays`. Newer events wait, a run writes as many full archives as there are
- events are deleted from Postgres after their archive was uploaded and read back. A run which fails
  or is cut off is continued by the next one
- tenants for which a deployment is still filling its tables are left for a later run
- the response is `{ archived, failed }`, with status 500 if a tenant failed. From your own code:
  `sq.schema.archive()`
- without `olderThanDays` nothing new is archived. Keep `s3` configured as long as there are
  archives: deploying reads them and invalidating writes them
