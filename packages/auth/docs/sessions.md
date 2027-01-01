---
title: Login and sessions
description: Log users in and out, and use the session on the server and in the browser.
highlight: false
---

A login creates a session and sets two `httpOnly` cookies:

| Cookie               | Contains                                                                    | Lives  |
| -------------------- | --------------------------------------------------------------------------- | ------ |
| `sequential-token`   | The access token: a JWT with `tenantId`, `sub` (the user id), `sid` (the session id) and `scopes` | 5 min |
| `sequential-refresh` | The refresh token, which gets new access tokens. Only a hash of it is stored | 30 days |

Sequential reads and verifies the access token itself, so its HTTP routes need no setup. The token is
renewed by [`useSession`](./react.md#usesession) in the browser and by
[`withFreshSession`](#renew-the-token-before-rendering) before pages render.

## Log in and out

With the [hooks](./react.md): `useLogin`, `useLogout`, `useLogoutAll`. Over HTTP:

| Endpoint          | Input             | Result |
| ----------------- | ----------------- | ------ |
| `POST login`      | `email, password` | `{ status: "ok", session }`, or `{ status: "two_factor_required", challenge }`, see [2FA](./two-factor.md#log-in) |
| `POST logout`     |                   | Ends this session |
| `POST logout-all` |                   | Ends all sessions of the user |

A wrong password, an unknown address and a disabled user all answer `invalid_credentials`.

## On the server

`authServer.getSession` returns the session or null. It is checked against the database, and also found
if only the refresh cookie is still valid.

```ts
interface Session {
    id: string;
    tenantId: string;
    user: User;
    scopes: string[]; // typed as the scopes of your definition
    caller: object; // who reads and publishes as this user, for the functions of sequential
}
```

### Server components

```tsx
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { authServer } from "@/auth-server";
import { sq } from "@/sequential";

export default async function TeamPage() {
    const session = await authServer.getSession(await headers());
    if (!session) {
        redirect("/login");
    }

    // with the permissions of the user
    const users = await sq.getAll(session.tenantId, session.caller, "authUsers");

    return (
        <ul>
            {users.map(user => (
                <li key={user.id}>{user.email}</li>
            ))}
        </ul>
    );
}
```

### Route handlers

```ts
import { authServer } from "@/auth-server";

export async function GET(request: Request) {
    const session = await authServer.getSession(request);
    if (!session) {
        return new Response("unauthenticated", { status: 401 });
    }

    return Response.json({ email: session.user.email });
}
```

`getSession` also takes the access token as `Authorization: Bearer <token>`.

### Server actions

`authServer.call` runs any [endpoint](./http-api.md) as a function. It returns the cookies to set, and
throws an `AuthError`.

```ts
"use server";

import { isAuthError } from "@caidant/sequential-auth";
import { cookies, headers } from "next/headers";
import { authServer } from "@/auth-server";

export async function logIn(email: string, password: string) {
    try {
        const result = await authServer.call(
            "POST login",
            { email, password },
            { headers: await headers() }
        );

        const jar = await cookies();
        for (const cookie of result.cookies) {
            jar.set(cookie.name, cookie.value, cookie.options);
        }

        return result.data.status;
    } catch (error) {
        if (isAuthError(error)) {
            return error.code;
        }
        throw error;
    }
}
```

For endpoints without input, pass `undefined` as the second argument.

### Renew the token before rendering

Server components cannot set cookies, and code which reads the access token itself needs a valid one.
`withFreshSession` renews it in `proxy.ts` (`middleware.ts` before Next.js 16).
[`withAuth`](./installation.md#what-withauth-does) creates that file, with `newAuthProxy(authServer)`, which does this:

```ts
import { type NextRequest, NextResponse } from "next/server";
import { authServer } from "@/auth-server";

export function proxy(request: NextRequest) {
    return authServer.withFreshSession(request, headers =>
        NextResponse.next({ request: { headers } })
    );
}
```

- `headers` are the request headers with the new token, for the page which renders now
- The new cookies are added to the returned response
- It does nothing while the token is fresh and for requests under `basePath`
- A response which gets cookies also gets `Cache-Control: private, no-store`
- If the session is over, it removes the cookies. It does not redirect
- If renewing fails for another reason, e.g. the database is away, the request continues and `onError`
  gets the error

## Claims of your app

`restrict` of a projection matches rows against the claims of the token (see the permissions page of
sequential). The `claims` option adds yours:

```ts
export const authServer = auth.server(sq, {
    // …
    claims: async ({ tenantId, user }) => {
        const teams = await sq.getAll(tenantId, { superuser: true }, "teams", {
            filter: { memberIds: { contains: [user.id] } },
        });

        return { factory: { teams: teams.map(team => team.id) } }; // claim path "factory.teams"
    },
});
```

- It is called whenever an access token is issued (login and renewal, so at least every `ttl.accessToken`)
  and by `getSession`, whose `caller.claims` then holds them too, always current. A change shows in the
  token of the browser with its next renewal
- Return a plain object which can be a JSON. It is in the cookie, which browsers limit to about 4 KB:
  keep it small, store ids and not data
- `tenantId`, `sub`, `sid`, `scopes`, `superuser`, `exp`, `iat`, `nbf`, `iss`, `aud` and `jti` are reserved:
  returning one fails the login (`internal_error`, the error goes to `onError`)
- Name each claim yourself, don't spread the fields of a user or data of others into the result: `restrict`
  trusts the claims
- Trusted code, so read with `{ superuser: true }`. If `claims` throws, nobody can log in or renew

## Manage sessions

| Who                   | Endpoint or function                                            |
| --------------------- | --------------------------------------------------------------- |
| The user              | `GET sessions` lists their sessions, `POST sessions/revoke` with `{ sessionId }` ends one |
| Trusted code          | `authServer.admin.revokeSessions(tenantId, userId)`             |

Sessions also end by themselves:

| Event                                  | Ended sessions of the user |
| -------------------------------------- | -------------------------- |
| Password reset, `admin.setPassword`    | all                        |
| User disabled or deleted               | all                        |
| Password changed by the user           | all, the response has a new one |
| Two-factor authentication enabled      | all, the response has a new one |

While [2FA is required](./two-factor.md#require-it) for a user who has none, none of their sessions is valid.

`password/change` and `2fa/enable` also replace the session they are called with: the response sets new
cookies and contains the new `session`. The hooks handle that, with `authServer.call` set the returned
cookies.

A user has at most 50 sessions, a further login ends the oldest one.

### When revoking takes effect

| Checked by                                             | A revoked session stops working |
| ------------------------------------------------------ | ------------------------------- |
| `authServer.getSession`, the auth API, `POST refresh`  | immediately                     |
| Sequential's own routes: publishes, reads, live reads  | **when its access token expires, up to `ttl.accessToken` (5 min) later** |

Sequential verifies the access token without asking the database. Until it expires, it also keeps the
scopes it was issued with, also for a user who was disabled or deleted. Check `getSession` before
operations for which that is too long.

## Reauthentication

Some endpoints need more than a session: `email/change`, `2fa/setup`, `2fa/disable`,
`2fa/recovery-codes`, `sso/link` and `sso/unlink`. Send one of these with their input, else they fail
with `reauthentication_required`:

| The user has        | Send                                                          |
| ------------------- | ------------------------------------------------------------- |
| 2FA                 | `code`: a code of the authenticator app or a recovery code. The password is not enough |
| A password, no 2FA  | `password`                                                    |

Users who have neither a password nor 2FA (they log in with SSO) send nothing, and have to have logged in
within `ttl.recentLogin`.

`password/change` takes `currentPassword`, and additionally `code` if the user has 2FA.

## What needs the refresh token

An access token alone, as cookie or as `Bearer`, cannot lead to access which outlives it. These also need the
refresh cookie of the same session, else they fail with `unauthenticated`:

- the endpoints which need a reauthentication
- `password/change` and `2fa/enable`, which replace the session
- `email/confirm` and the callback of `sso/link`
- everything which changes other users, invitations or roles: `invites`, `invites/revoke`, `users/update`,
  `users/roles`, `users/disable`, `users/enable`, `users/delete`, `roles`, `roles/update`, `roles/delete`

There is nothing to do for this in the hooks, with a same-origin `fetch`, or with
`authServer.call(endpoint, input, { headers: await headers() })`: the cookie is part of the request. A client
which only has a `Bearer` token cannot call them. `authServer.admin.*` needs no session.
