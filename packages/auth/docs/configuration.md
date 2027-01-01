---
title: Configuration
description: The options of auth.server, with their defaults.
highlight: false
---

All settings are the second argument of `auth.server(sq, options)`. They are checked when the server is
used for the first time, so a build works without the secrets.

## Options

The package reads no environment variables. Everything is passed to `auth.server`, where you decide where the
values come from and what their variables are called. `AUTH_SECRET` and the like in the examples are only names.

| Option           | Default         |                                                                                  |
| ---------------- | --------------- | -------------------------------------------------------------------------------- |
| `secret`         | required        | Random, at least 32 characters, different from `jwtSecret`. See below            |
| `jwtSecret`      | required        | Random, at least 32 characters. Signs the access tokens. The same value as `auth.jwtSecret` of sequential. The tokens have no `iss` and `aud`, so leave `auth.issuer` and `auth.audience` of sequential out |
| `baseUrl`        | required        | The url of the app, or `(tenantId) => string` for [one per tenant](./tenants.md#resolve-the-tenant) |
| `redis`          | required        | `{ url, token? }`: a `redis://` or `rediss://` url, or the http url and token of Upstash |
| `tenant`         | required        | `(request) => tenantId \| null`, see [Tenants](./tenants.md#resolve-the-tenant)  |
| `sendEmail`      | required        | Renders and sends the [emails](./emails.md)                                      |
| `basePath`       | `"/api/auth"`   | Where the handlers are served                                                    |
| `registration`   | `"invite"`      | `"open"` lets everyone [register](./registration.md)                             |
| `firstUser`      | `false`         | `true`, or `(tenantId) => boolean`: whoever comes first to a tenant which never had a user becomes its owner. See [the first user](./installation.md#the-first-user) |
| `defaultRoles`   | `["member"]`    | Roles of users who register themselves. Roles of the code, never `owner`         |
| `claims`         | none            | `({ tenantId, user }) => object`: more claims for the access token, see [claims](./sessions.md#claims-of-your-app) |
| `providers`      | `[]`            | [SSO providers](./sso.md)                                                        |
| `pages`          | see below       | Paths of your pages, which emails and redirects point to                         |
| `ttl`            | see below       | Lifetimes in seconds                                                             |
| `password`       | `{ minLength: 8 }` | Passwords have at most 512 characters                                         |
| `cookies`        | see below       | Names and domain of the cookies                                                  |
| `twoFactor`      | `{ required: false }` | `{ required }`: a boolean or a function per user, see [Require 2FA](./two-factor.md#require-it) |
| `totp`           | host of `baseUrl` | `{ issuer }`: the name shown in authenticator apps                             |
| `rateLimits`     | see below       | Attempts per time window                                                         |
| `trustedProxies` | `1`             | Number of proxies in front of the app which append to `x-forwarded-for`. See [the IP of a request](#the-ip-of-a-request) |
| `clientIp`       | see below       | `(request) => string \| null`: the IP for rate limits, instead of reading it from the headers |
| `trustedOrigins` | `[]`            | Origins besides the one of `baseUrl` which may send `POST` requests              |
| `minResponseMs`  | `500`           | The least duration of `register` and `password/forgot`, so that it does not tell whether a user exists |
| `onError`        | `console.error` | Gets unexpected errors. Clients only get `internal_error`                        |

Passwords, stored 2FA secrets, linked SSO accounts and the links in emails depend on `secret`. **Changing
it invalidates all of them**, so treat it as permanent.

## The IP of a request

The rate limits per IP use, unless `clientIp` is set:

| `trustedProxies` | IP                                                                                          |
| ---------------- | ------------------------------------------------------------------------------------------- |
| `1` (default)    | The last entry of `x-forwarded-for`, which the proxy in front of the app added. Right on Vercel |
| `n`              | The `n`th entry from the right. What is left of it was sent by the client and is ignored    |
| `0`              | No header is read, the IP is unknown                                                        |

Without `x-forwarded-for`, `x-real-ip` is used.

If the IP of a request is unknown (`trustedProxies: 0`, no header, or `clientIp` returns null), the limits
per IP don't apply to it, as all clients would share them, and `login` counts per address. Set `clientIp`
to keep them.

## `pages`

Paths relative to `baseUrl`. `{tenantId}` is replaced by the id of the tenant.

| Key             | Default              | The page                                                       |
| --------------- | -------------------- | -------------------------------------------------------------- |
| `signIn`        | `/login`             | Logs in. Failed SSO logins arrive with `?error=<code>`         |
| `twoFactor`     | `/login/two-factor`  | Asks for the code after an SSO login, gets `?returnTo=`        |
| `twoFactorSetup` | `/login/two-factor-setup` | Sets up [required 2FA](./two-factor.md#require-it) after an SSO login, gets `?returnTo=` |
| `verifyEmail`   | `/register/confirm`  | Gets `?token=`, calls `register/confirm`                       |
| `resetPassword` | `/reset-password`    | Gets `?token=`, calls `password/reset`                         |
| `invite`        | `/invite`            | Gets `?token=`, calls `invites/accept` or starts an SSO login  |
| `changeEmail`   | `/confirm-email`     | Gets `?token=`, calls `email/confirm`                          |

## `ttl`

| Key             | Default | How long                                                              |
| --------------- | ------- | --------------------------------------------------------------------- |
| `accessToken`   | 5 min   | An access token is valid                                              |
| `session`       | 30 days | Until a user has to log in again                                      |
| `registration`  | 1 day   | The link of a registration is valid                                   |
| `passwordReset` | 1 hour  | The link of a password reset is valid                                 |
| `invite`        | 7 days  | An invitation is valid                                                |
| `emailChange`   | 1 hour  | The link which confirms a new address is valid                        |
| `twoFactor`     | 5 min   | A user has to enter the second factor                                 |
| `twoFactorSetup` | 10 min | A user has to set up a [required second factor](./two-factor.md#require-it) |
| `sso`           | 10 min  | A user has to come back from a provider                               |
| `recentLogin`   | 10 min  | A login counts as [reauthentication](./sessions.md#reauthentication), for users without password and 2FA |

## `cookies`

| Key            | Default                |                                                            |
| -------------- | ---------------------- | ---------------------------------------------------------- |
| `accessToken`  | `"sequential-token"`   | The cookie which sequential reads                          |
| `refreshToken` | `"sequential-refresh"` |                                                            |
| `domain`       | none                   | Shares the cookies with subdomains. By default they belong to the host |

All cookies are `httpOnly`, `SameSite=Lax`, and `Secure` unless `baseUrl` is http on localhost.

## `rateLimits`

Each is `{ max, windowSeconds }`, counted per tenant. A request over a limit fails with `rate_limited`
and `retryAfter`, except over `emailPerAddress`: `register`, `password/forgot` and `email/change` then
answer as usual and send nothing, so that nobody can make them fail for someone else.

| Key               | Default         | Counts                                                        |
| ----------------- | --------------- | ------------------------------------------------------------- |
| `login`           | 10 per 15 min   | Logins with one address from one IP. Reset by a successful login |
| `loginPerEmail`   | 50 per 15 min   | Logins with one address, from all IPs. Attempts over `login` don't count |
| `loginPerIp`      | 100 per 15 min  | Logins from one IP                                            |
| `verifyPerUser`   | 10 per 15 min   | Codes and passwords of one user: 2FA and reauthentication     |
| `emailPerAddress` | 5 per hour      | Emails to one address, counted separately for registrations, resets, address changes and invitations. Invitations over it fail with `rate_limited` |
| `emailPerIp`      | 30 per hour     | Requests which send emails, from one IP                       |
| `tokenPerIp`      | 60 per 15 min   | Links from emails which are used, from one IP                 |
