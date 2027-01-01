# Sequential Auth

User management, login and sessions for apps built with
[`@caidant/sequential`](https://www.npmjs.com/package/@caidant/sequential): email and password, two-factor authentication,
SSO, invitations, roles and scopes, with HTTP handlers and headless React hooks.

## Documentation

The documentation is in [`docs/`](docs/index.md). It is part of the npm package and the source of the
docs site. Start with the [quick start](docs/installation.md).

| Topic           | Pages |
| --------------- | ----- |
| Start           | [Installation](docs/installation.md) · [Configuration](docs/configuration.md) · [Best practices](docs/best-practices.md) · [Security](docs/security.md) |
| Logging in      | [Login and sessions](docs/sessions.md) · [Registration and invitations](docs/registration.md) · [Two-factor authentication](docs/two-factor.md) · [SSO](docs/sso.md) |
| Managing users  | [Tenants](docs/tenants.md) · [Users](docs/users.md) · [Roles and scopes](docs/roles.md) · [Personal data](docs/personal-data.md) |
| Building the UI | [React hooks](docs/react.md) · [Emails](docs/emails.md) · [HTTP API and errors](docs/http-api.md) |

## Coding agents

Agents don't know this package from their training. Add this to the `AGENTS.md` (or `CLAUDE.md`) of
your project, so they read the docs of the installed version:

```md
# Auth

This project uses `@caidant/sequential-auth`, which is not part of your training data. Before you write
or change code which uses it, read `node_modules/@caidant/sequential-auth/docs/index.md` and the pages
it points to for your task. Always read `node_modules/@caidant/sequential-auth/docs/best-practices.md`.
```

## License

[Apache-2.0](LICENSE)
