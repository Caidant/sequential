# Sequential

Event sourcing for Postgres and React. Events are published, projections are derived from them and read with
permissions, pagination and live updates.

```bash
pnpm add @caidant/sequential
```

**[Documentation](https://sequential-docs.vercel.app)**: start with the
[quick start](https://sequential-docs.vercel.app/docs/installation) or read
[how it works](https://sequential-docs.vercel.app/docs/how-it-works).

## Packages

| Package                                    | Name                    | Description                                              |
| ------------------------------------------ | ----------------------- | -------------------------------------------------------- |
| [`packages/sequential`](packages/sequential) | `@caidant/sequential` | The framework, see its [docs](packages/sequential/docs/index.md)   |
| [`packages/auth`](packages/auth) | `@caidant/sequential-auth` | Users, login and sessions for sequential apps, see its [docs](packages/auth/docs/index.md) |
| [`packages/docs`](packages/docs)           | `@sequential/docs`      | The documentation site (Next.js + Fumadocs)              |

## Development

A [Turborepo](https://turborepo.dev) monorepo with pnpm workspaces.

```bash
pnpm install
```

The tests need Postgres, Redis and S3:

```bash
docker compose up -d --wait
```

All commands run in every package which has them:

| Command      | What it does                          |
| ------------ | ------------------------------------- |
| `pnpm dev`   | Starts the dev servers (docs on 3000) |
| `pnpm build` | Builds all packages                   |
| `pnpm test`  | Runs the tests                        |
| `pnpm lint`  | Type checks, lints, checks formatting |
| `pnpm format`| Fixes lint and formatting issues      |

To run one in a single package, add a filter, e.g. `pnpm build --filter=@sequential/docs`.

## Contributing

See the [contributing guide](https://github.com/Caidant/.github/blob/main/CONTRIBUTING.md). Report vulnerabilities as
the [security policy](https://github.com/Caidant/.github/blob/main/SECURITY.md) describes, not in public issues.

## License

[Apache-2.0](LICENSE)
