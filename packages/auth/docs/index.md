---
title: Auth
description: User management, login, sessions, 2FA and SSO for apps built with sequential.
highlight: false
---

`@caidant/sequential-auth` adds users and login to an app built with sequential:

- **Login** with email and password, Google, Microsoft, GitHub or any OpenID Connect provider, and TOTP two-factor authentication
- **Sessions** with a short lived JWT, which sequential accepts as it is, and a revocable refresh token
- **Registration** open or by invitation. Your app renders and sends the emails
- **Users, roles and scopes** per tenant, with your own user fields and with roles which admins create at runtime
- **Stored with sequential**, as events and projections in the database of the tenant
- **Headless**: HTTP handlers, server functions and React hooks. The pages and forms are yours

## Where to look

| I want to                                      | Page                                      |
| ---------------------------------------------- | ----------------------------------------- |
| Add auth to an app                             | [Installation](./installation.md)         |
| Set an option, lifetime or rate limit          | [Configuration](./configuration.md)       |
| Write code which is secure                     | [Best practices](./best-practices.md)     |
| Check the setup before going live              | [Security](./security.md)                 |
| Log in and out, protect pages and actions      | [Login and sessions](./sessions.md)       |
| Let people sign up or invite them              | [Registration and invitations](./registration.md) |
| Offer two-factor authentication                | [Two-factor authentication](./two-factor.md) |
| Add "Log in with Google"                       | [SSO](./sso.md)                           |
| Create a tenant and its first owner            | [Tenants](./tenants.md)                   |
| List, edit, disable users, add fields to them  | [Users](./users.md)                       |
| Control who may do what                        | [Roles and scopes](./roles.md)            |
| Delete a user and their personal data          | [Personal data](./personal-data.md)       |
| Build the UI                                   | [React hooks](./react.md)                 |
| Send the emails                                | [Emails](./emails.md)                     |
| Call the API without the hooks, handle errors  | [HTTP API and errors](./http-api.md)      |

## Entry points

| Import                                   | Runs in            | Contains                                                         |
| ---------------------------------------- | ------------------ | ---------------------------------------------------------------- |
| `@caidant/sequential-auth`           | server             | `defineAuth`, the providers, `AUTH_SCOPES`, `AuthError`, `isAuthError`, types |
| `@caidant/sequential-auth/react`     | client             | `newAuthReact`, `newAuthClient`, `AuthError`, `isAuthError`      |
| `@caidant/sequential-auth/providers` | anywhere           | `google`, `microsoft`, `github`, `oidc`                          |
| `@caidant/sequential-auth/next`      | `next.config.ts`   | [`withAuth`](./installation.md#what-withauth-does)               |
| `@caidant/sequential-auth/next/server` | server           | `newAuthProxy`, `newAuthRoute`                                   |
