---
title: React hooks
description: Hooks for the session and for every endpoint of the auth API.
highlight: false
---

Create them once, with the type of your definition, and import them from there:

```ts
// auth-client.ts
"use client";

import { newAuthReact } from "@caidant/sequential-auth/react";
import type { auth } from "./auth";

export const {
    ssoUrl,
    useSession,
    useLogin,
    useLogout,
    // ...the hooks you use
} = newAuthReact<typeof auth>();
```

There is no provider component.

| Option of `newAuthReact` | Default       |                                                    |
| ------------------------ | ------------- | -------------------------------------------------- |
| `basePath`               | `"/api/auth"` | The `basePath` of the server                       |
| `refreshBefore`          | `30`          | Seconds before expiry at which the token is renewed |
| `fetch`                  | global        | Another `fetch`                                    |

## `useSession`

```tsx
const { status, user, session, error, hasScope, refresh } = useSession();
```

| `status`            | Meaning                                                   |
| ------------------- | --------------------------------------------------------- |
| `"loading"`         | Not known yet, also during server rendering               |
| `"authenticated"`   | `session` and `user` are set                              |
| `"unauthenticated"` | Nobody is logged in                                       |
| `"error"`           | The server could not be asked, see `error`. It is retried |

While a component uses it, the access token is renewed before it expires and when the tab gets focus
again. Tabs coordinate the renewal and notice logins and logouts of each other. A session which is loaded
stays during network failures.

Keep one `useSession` mounted wherever the app uses sequential's live hooks, e.g. in the layout: they need
a valid token too.

`hasScope(scope)` is for deciding what to show. The server decides what is allowed.

## Actions

Every changing endpoint is a hook which returns:

```ts
const { run, pending, error, reset } = useLogin();

const result = await run({ email, password }); // null if it failed
```

| Field     |                                                                        |
| --------- | ---------------------------------------------------------------------- |
| `run`     | Takes the input of the endpoint. Never throws: resolves to null on failure |
| `pending` | A call is running                                                      |
| `error`   | The `AuthError` of the last call, with `code`, `message` and, if rate limited, `retryAfter` |
| `reset`   | Clears `error`                                                         |

Actions which change the session update `useSession`, also `useChangePassword` and `useEnableTwoFactor`,
which replace it.

| Hook                         | Endpoint             | Docs |
| ---------------------------- | -------------------- | ---- |
| `useLogin`                   | `login`              | [Sessions](./sessions.md#log-in-and-out) |
| `useLogout`, `useLogoutAll`  | `logout`, `logout-all` | [Sessions](./sessions.md#log-in-and-out) |
| `useRevokeSession`           | `sessions/revoke`    | [Sessions](./sessions.md#manage-sessions) |
| `useCreateFirstUser`         | `first-user`         | [The first user](./installation.md#the-first-user) |
| `useRegister`                | `register`           | [Registration](./registration.md#registration-form) |
| `useConfirmRegistration`     | `register/confirm`   | [Registration](./registration.md#registration-form) |
| `useForgotPassword`          | `password/forgot`    | [Passwords](./registration.md#forgotten-passwords) |
| `useResetPassword`           | `password/reset`     | [Passwords](./registration.md#forgotten-passwords) |
| `useChangePassword`          | `password/change`    | [Users](./users.md#what-users-change-themselves) |
| `useChangeEmail`             | `email/change`       | [Users](./users.md#what-users-change-themselves) |
| `useConfirmEmail`            | `email/confirm`      | [Users](./users.md#what-users-change-themselves) |
| `useUpdateProfile`           | `profile`            | [Users](./users.md#what-users-change-themselves) |
| `useVerifyTwoFactor`         | `2fa/verify`         | [2FA](./two-factor.md#log-in) |
| `useSetupTwoFactor`          | `2fa/setup`          | [2FA](./two-factor.md#turn-it-on) |
| `useEnableTwoFactor`         | `2fa/enable`         | [2FA](./two-factor.md#turn-it-on) |
| `useDisableTwoFactor`        | `2fa/disable`        | [2FA](./two-factor.md#recovery-codes-and-turning-it-off) |
| `useRegenerateRecoveryCodes` | `2fa/recovery-codes` | [2FA](./two-factor.md#recovery-codes-and-turning-it-off) |
| `useLinkProvider`            | `sso/link`           | [SSO](./sso.md#link-and-unlink) |
| `useUnlinkProvider`          | `sso/unlink`         | [SSO](./sso.md#link-and-unlink) |
| `useInvite`                  | `invites`            | [Invitations](./registration.md#invitations) |
| `useRevokeInvite`            | `invites/revoke`     | [Invitations](./registration.md#rules-of-invitations) |
| `useLookupInvite`            | `invites/lookup`     | [Invitations](./registration.md#invitations) |
| `useAcceptInvite`            | `invites/accept`     | [Invitations](./registration.md#invitations) |
| `useUpdateUser`              | `users/update`       | [Users](./users.md#manage-users) |
| `useSetUserRoles`            | `users/roles`        | [Users](./users.md#manage-users) |
| `useDisableUser`             | `users/disable`      | [Users](./users.md#manage-users) |
| `useEnableUser`              | `users/enable`       | [Users](./users.md#manage-users) |
| `useDeleteUser`              | `users/delete`       | [Personal data](./personal-data.md) |
| `useCreateRole`              | `roles`              | [Roles](./roles.md#runtime-roles) |
| `useUpdateRole`              | `roles/update`       | [Roles](./roles.md#runtime-roles) |
| `useDeleteRole`              | `roles/delete`       | [Roles](./roles.md#runtime-roles) |

For example, a password change, which needs the code of users with 2FA:

```ts
const { user } = useSession();
const change = useChangePassword();

await change.run({
    currentPassword,
    password,
    ...(user?.twoFactorEnabled ? { code } : {}),
});
```

If the app [requires 2FA](./two-factor.md#require-it), `useLogin`, `useConfirmRegistration` and `useAcceptInvite`
can return `{ status: "two_factor_setup_required", challenge }`: pass the challenge to `useSetupTwoFactor` and
`useEnableTwoFactor`, see [the component](./two-factor.md#require-it).

## Queries

`useSessions`, `useIdentities`, `useProviders`, `useRoles` and `useFirstUser` (`{ available }`, see
[the first user](./installation.md#the-first-user)) read:

```ts
const { data, loading, error, reload } = useSessions();
```

| Hook            | `data`                        |
| --------------- | ----------------------------- |
| `useProviders`  | `{ providers: { id, name }[] }` |
| `useSessions`   | `{ sessions }` of the user, with `current` marking this one |
| `useIdentities` | `{ hasPassword, providers }` of the user |
| `useRoles`      | `{ roles, assignableScopes }` |

They load on mount and on `reload()`. For lists which update live, e.g. of users, read the projection
`authUsers` with the hooks of sequential.

## `ssoUrl`

`ssoUrl(provider, { returnTo?, invite? })` is the url to send the browser to for a
[login with a provider](./sso.md).

## Without React

`newAuthClient<typeof auth>(options)`, from the same entry point and with the same options, is what the
hooks use: `get(path)`, `post(path, input)` (both throw an `AuthError`), `subscribe(listener)`,
`getState()`, `refresh()` and `ssoUrl`. It is also the `client` which `newAuthReact` returns.
