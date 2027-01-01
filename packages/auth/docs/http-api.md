---
title: HTTP API and errors
description: The endpoints of authServer.handlers and the error codes.
highlight: false
---

The [hooks](./react.md) and `authServer.call` use these endpoints. Paths are relative to `basePath`
(`/api/auth`).

- `POST` takes and returns JSON, at most 64 KB, with `Content-Type: application/json`
- `POST` is only accepted with the `Origin` of `baseUrl` or of `trustedOrigins`, or without `Origin` and with
  `Sec-Fetch-Site: same-origin`. Anything else fails with `csrf`
- The session comes from the cookies, which the responses set and clear. Some endpoints
  [need the refresh cookie](./sessions.md#what-needs-the-refresh-token)
- The types of all inputs and outputs are exported as `AuthApi`

## Endpoints

"ok" is `{ "status": "ok" }`. "login result" is `{ status: "ok", session }`,
`{ status: "two_factor_required", challenge }` or, if [2FA is required](./two-factor.md#require-it),
`{ status: "two_factor_setup_required", challenge }`. "reauth" is `password?` or `code?`, see
[reauthentication](./sessions.md#reauthentication).

| Endpoint                  | Needs               | Input                              | Output |
| ------------------------- | ------------------- | ---------------------------------- | ------ |
| `GET session`             |                     |                                    | `{ session }`, null for visitors |
| `GET providers`           |                     |                                    | `{ providers }` |
| `GET sessions`            | session             |                                    | `{ sessions }` |
| `GET identities`          | session             |                                    | `{ hasPassword, providers }` |
| `GET roles`               | `auth:roles:read`, `auth:roles:manage`, `auth:users:invite` or `auth:users:update` |  | `{ roles, assignableScopes }` |
| `GET first-user`          |                     |                                    | `{ available }` |
| `GET sso/:id`             |                     | query `returnTo?`, `invite?`       | redirect to the provider |
| `GET sso/:id/callback`    |                     | from the provider                  | redirect to the app |
| `POST refresh`            | refresh cookie      |                                    | `{ session }` |
| `POST login`              |                     | `email, password`                  | login result |
| `POST logout`             |                     |                                    | ok |
| `POST logout-all`         | session             |                                    | ok |
| `POST sessions/revoke`    | session             | `sessionId`                        | ok |
| `POST first-user`         | [no user so far](./installation.md#the-first-user) | `email, password, name?, fields?` | login result |
| `POST register`           | open registration   | `email, name?, fields?`            | ok |
| `POST register/confirm`   | open registration   | `token, password`                  | login result |
| `POST password/forgot`    |                     | `email`                            | ok |
| `POST password/reset`     |                     | `token, password`                  | ok |
| `POST password/change`    | session             | `currentPassword, password, code?` (`code` with 2FA) | `{ status: "ok", session }`, a new session |
| `POST email/change`       | session, reauth     | `email`                            | ok |
| `POST email/confirm`      | session of the user | `token`                            | ok |
| `POST profile`            | session             | `name?, fields?`                   | `{ user }` |
| `POST 2fa/verify`         | challenge           | `code, challenge?`                 | login result |
| `POST 2fa/setup`          | session and reauth, or setup challenge | `challenge?`    | `{ secret, uri }` |
| `POST 2fa/enable`         | session or setup challenge | `code, challenge?`          | `{ recoveryCodes, session }`, a new session |
| `POST 2fa/disable`        | session, reauth     |                                    | ok |
| `POST 2fa/recovery-codes` | session, reauth     |                                    | `{ recoveryCodes }` |
| `POST sso/link`           | session, reauth     | `provider, returnTo?`              | `{ url }` |
| `POST sso/unlink`         | session, reauth     | `provider`                         | ok |
| `POST invites`            | `auth:users:invite` | `email, roles`                     | `{ inviteId }` |
| `POST invites/revoke`     | `auth:users:invite` | `inviteId`                         | ok |
| `POST invites/lookup`     |                     | `token`                            | `{ email, roles, expiresAt }` |
| `POST invites/accept`     |                     | `token, password, name?, fields?`  | login result |
| `POST users/update`       | `auth:users:update` | `userId, name?, fields?`           | `{ user }` |
| `POST users/roles`        | `auth:users:update` | `userId, roles`                    | `{ user }` |
| `POST users/disable`      | `auth:users:update` | `userId`                           | ok |
| `POST users/enable`       | `auth:users:update` | `userId`                           | ok |
| `POST users/delete`       | `auth:users:delete` | `userId`                           | ok |
| `POST roles`              | `auth:roles:manage` | `name, scopes`                     | `{ role }` |
| `POST roles/update`       | `auth:roles:manage` | `id, name?, scopes?`               | `{ role }` |
| `POST roles/delete`       | `auth:roles:manage` | `id`                               | ok |

## Errors

A failed request answers with the status of its code and:

```json
{ "error": { "code": "rate_limited", "message": "too many attempts, try again later", "retryAfter": 42 } }
```

`retryAfter` (seconds, also the `Retry-After` header) is only there for `rate_limited`. On the server and in
the hooks it is an `AuthError` with `code`, `status`, `message` and `retryAfter`, which `isAuthError` recognizes.
Branch on `code`, messages can change.

| Code                         | Status | Meaning |
| ---------------------------- | ------ | ------- |
| `invalid_request`            | 400    | The input is malformed |
| `invalid_token`              | 400    | A link or challenge is invalid, expired or used |
| `weak_password`              | 400    | The new password is too short or too long |
| `scope_not_assignable`       | 400    | Runtime roles cannot have this scope |
| `sso_failed`                 | 400    | The login with the provider did not complete |
| `invalid_credentials`        | 401    | Wrong email or password |
| `invalid_code`               | 401    | Wrong or used 2FA or recovery code |
| `unauthenticated`            | 401    | There is no valid session |
| `reauthentication_required`  | 403    | Send `password` or `code`, or log in again |
| `forbidden`                  | 403    | A scope is missing |
| `two_factor_enforced`        | 403    | 2FA is required for the user and cannot be turned off |
| `first_user_closed`          | 403    | `firstUser` is off, or the tenant had a user or has an invitation |
| `csrf`                       | 403    | The request came from another origin |
| `registration_closed`        | 403    | `registration` is `"invite"` |
| `email_not_verified`         | 403    | The provider does not say that the address is verified |
| `email_mismatch`             | 403    | SSO: the account at the provider has another address than the invitation |
| `user_disabled`              | 403    | SSO login of a disabled user |
| `not_found`                  | 404    | Unknown path, or nothing to unlink |
| `unknown_tenant`             | 404    | The request has no tenant, or it does not exist |
| `user_not_found`             | 404    | No user with this id |
| `role_not_found`             | 404    | No role with this name or id |
| `invite_not_found`           | 404    | No open invitation with this id |
| `session_not_found`          | 404    | The user has no session with this id |
| `provider_not_found`         | 404    | No provider with this id is configured |
| `method_not_allowed`         | 405    | `GET` instead of `POST`, or the other way |
| `email_taken`                | 409    | A user has this address |
| `account_exists`             | 409    | SSO: a user has this address and cannot be linked automatically |
| `identity_in_use`            | 409    | SSO: the provider account belongs to another user |
| `last_owner`                 | 409    | The tenant would have no owner left |
| `last_login_method`          | 409    | The user could not log in anymore without this provider |
| `role_name_taken`            | 409    | A role has this name |
| `two_factor_already_enabled` | 409    | 2FA is on already |
| `two_factor_not_enabled`     | 409    | 2FA is off |
| `two_factor_not_set_up`      | 409    | `2fa/setup` was not called |
| `tenant_exists`              | 409    | `admin.createTenant` for a tenant which has users |
| `password_not_set`           | 409    | The user has no password to change. They set one with a password reset |
| `payload_too_large`          | 413    | The body is larger than 64 KB |
| `unsupported_media_type`     | 415    | The body is not `application/json` |
| `rate_limited`               | 429    | See [rate limits](./configuration.md#ratelimits) |
| `internal_error`             | 500    | Unexpected. The error went to `onError` |
| `email_failed`               | 502    | An invitation could not be sent |
| `network_error`              | -      | Client only: the server could not be reached or did not answer with JSON |
