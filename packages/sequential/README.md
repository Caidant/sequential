# Sequential

Event sourcing with projections on Postgres. Events are published, projections are derived from them
and read with permissions, pagination and live updates in React.

## Documentation

The documentation is in [`docs/`](docs/index.md). It is part of the npm package and the source of the
docs site. Start with the [quick start](docs/installation.md).

| Topic     | Pages |
| --------- | ----- |
| Start     | [How it works](docs/how-it-works.md) · [Installation](docs/installation.md) · [Configuration](docs/configuration.md) · [Best practices](docs/best-practices.md) · [Security](docs/security.md) |
| Schema    | [Events](docs/events.md) · [Projections](docs/projections.md) · [Queries](docs/queries.md) · [Permissions](docs/permissions.md) |
| Using it  | [Publishing and commands](docs/publishing.md) · [Reading](docs/reading.md) · [History of a row](docs/history.md) · [React hooks](docs/react.md) · [Files](docs/files.md) · [Personal data (GDPR)](docs/gdpr.md) |
| Running it | [Deploying](docs/deploying.md) · [Archiving events](docs/archiving.md) · [Cron jobs and storage](docs/operations.md) · [Without Next.js](docs/without-nextjs.md) |

## Coding agents

Agents don't know this framework from their training. Add this to the `AGENTS.md` (or `CLAUDE.md`) of
your project, so they read the docs of the installed version:

```md
# Sequential

This project uses `@caidant/sequential`, which is not part of your training data. Before you write or
change code which uses it, read `node_modules/@caidant/sequential/docs/index.md` and the pages it
points to for your task. Always read `node_modules/@caidant/sequential/docs/best-practices.md`.
```

## Design Decisions

- Which events with personal data were applied to which row is tracked in `projection_gdpr_event`, in the same transaction as the row. Invalidating therefore never searches the event stream. All deployments share the database of a tenant, so it writes the fallbacks into their tables directly, without webhooks
- Events are never deleted from the event log, also not on rollback. [Archiving](docs/archiving.md) moves them from the `event` table to S3 and [invalidating](docs/gdpr.md) only replaces values in their payload. This is ok, as new events cannot have backwards incompatible changes. There is just a "risk" that a new (optional) field might be reintroduced using a different type. This will be handled as if the field is undefined in case the old value is incompatible.
- The previously promoted deployment is kept as `superseded` when another one is promoted, so that it is not mistaken for one which was never deployed. It is ignored everywhere else: its tables can be dropped, it receives no events and new schemas are not validated against it
- An archive is a range of serials in `event_archive`. The range is chosen while no publish is running, as a running one might commit a lower serial, and the events are deleted in the transaction which marks the archive as complete
- S3 cannot be part of the transaction of an invalidation. The ids of the owners of archived events with personal data therefore stay in `event_archive_gdpr`, so that invalidating does not read S3, and the fallbacks are committed to `event_archive_rewrite`. They are applied to everything read from an archive until they are written to S3
- The history of a row is `projection_row_event (data_table_name, row_id, serial)`, written in the transaction which applies an event, also on a rebuild. Archiving uploads the rows of its range as JSON grouped by table and row next to the events, and in the same transaction as the events are deleted, replaces them with one `projection_row_archive (data_table_name, row_id, archive_first)` per row, which lets a read download only the archives which contain the row. The file also has the byte positions of the gzip members of 100 events in which the event archive is written, for range requests. An invalidation rewrites the archive and then this index; a read whose blocks do not match falls back to the whole archive. Reading merges the database and those archives by serial, as a table which is filled after the archive keeps its rows in the database
- File ids and their metadata are in `sequential_file` of the tenant database, the content is in S3 by its xxhash and size. xxhash is not collision resistant, so an upload which matches a stored hash is compared byte by byte before it is deduplicated
- Files are only deleted while no publish of the tenant is running, after checking the references again. Contents to delete are recorded in `sequential_file_blob` first, as S3 is not part of the transaction
- There is only one promoted deployment at a time. In order to promote a deployment it has to be a direct child of the current promoted deployment. In case another deployment was prooted before, the deployment is not allowed to be promoted. Instead a rollback and redeployment is needed.
- Event data matches the schema of an event even when its field data has another type than the schema when the schema field type allowes for undefined.
- events are not skipped in deployments as the webhook is registered right at deployment start. Events are directly transported to that endpoint and skipped until the deployment done flag is set for that table in the tenant. After that possible new events are iterated again by the deplyoment logic and in parallel new events can be applied directly to the projections. duplicates are skipped by the last_serial flag at projection row level
- The deployment workflow fills tables which are not done yet. Nobody else writes to them, so it applies the events in batches in the order of their serials and writes every changed row once per batch. For the last batch of a tenant publishing pauses, so that no event is missed between filling and marking the tables as done
- Publishing locks the affected rows of all deployments before the serial of the event is assigned and keeps them locked while the webhooks of the other deployments are called. This way the events of a row are applied in order everywhere
- Webhooks are called before the publish is committed. If the one of the promoted deployment fails, the publish fails. Any other deployment which fails is marked as failed: it cannot be promoted and has to be rolled back before the next deploy
- If publishing fails after a webhook succeeded (commit fails or the response is lost), the other deployment contains an event which does not exist

## License

[Apache-2.0](LICENSE)
