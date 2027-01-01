# Sequential

A [Turborepo](https://turborepo.dev) monorepo with pnpm workspaces.

| Package                                    | Name                    | Description                                              |
| ------------------------------------------ | ----------------------- | -------------------------------------------------------- |
| [`packages/sequential`](packages/sequential) | `@caidant/sequential` | The framework, see its [docs](packages/sequential/docs/index.md)   |
| [`packages/auth`](packages/auth) | `@caidant/sequential-auth` | Users, login and sessions for sequential apps, see its [docs](packages/auth/docs/index.md) |
| [`packages/docs`](packages/docs)           | `@sequential/docs`      | The documentation site (Next.js + Fumadocs)              |

## Development

```bash
pnpm install
```

The tests need Postgres and Redis:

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

## License

[Apache-2.0](LICENSE)
