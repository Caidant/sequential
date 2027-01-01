---
title: Installation
description: Add login and user management to a Next.js app which uses sequential.
highlight: false
---

Requires an app with `@caidant/sequential` set up (see the installation page of the sequential docs)
and Redis or Upstash. React is only needed for the hooks.

This package does not access S3 itself, but every login and every change of a user is an event of your app. Set up
S3 and `archive` as the installation of sequential describes, or these events stay in Postgres forever.

## Quick start (Next.js)

1. Install the package:

    ```bash
    pnpm add @caidant/sequential-auth
    ```

2. Define scopes, roles and user fields, in `auth.ts`. All of it is optional:

    ```ts
    import { defineAuth } from "@caidant/sequential-auth";

    export const auth = defineAuth({
        scopes: {
            "todos:read": { assignable: true },
            "todos:write": { assignable: true },
        },
        roles: {
            member: { scopes: ["todos:read", "todos:write", "auth:users:read"] },
        },
        userFields: {
            department: "String|Null",
        },
    });
    ```

3. Add its events and projections to your schema, in `sequential.ts`:

    ```ts
    import { newSequential } from "@caidant/sequential";
    import { auth } from "./auth";

    export const sq = newSequential([...auth.events], [...auth.projections], [], {
        database: { url: process.env.DATABASE_URL },
        redis: { url: process.env.REDIS_URL },
        auth: { jwtSecret: process.env.JWT_SECRET },
        secrets: {
            deploy: process.env.DEPLOY_SECRET,
            webhook: process.env.WEBHOOK_SECRET,
            cron: process.env.CRON_SECRET,
        },
        deployments: { id: process.env.VERCEL_DEPLOYMENT_ID },
        // and `archive`, as in the installation of sequential
    });
    ```

4. Create the server side, in `auth-server.ts`. It has to export `authServer`.
   [`sendEmail`](./emails.md) sends the emails:

    ```ts
    import { auth } from "./auth";
    import { sq } from "./sequential";

    export const authServer = auth.server(sq, {
        secret: process.env.AUTH_SECRET,
        jwtSecret: process.env.JWT_SECRET,
        baseUrl: process.env.APP_URL,
        redis: { url: process.env.REDIS_URL },
        tenant: () => "main", // an app for many customers resolves it, see Tenants
        firstUser: true, // see the warning below
        sendEmail: async email => {
            console.log(email.type, email.to, email.url);
        },
    });
    ```

    > **Warning:** with `firstUser: true`, whoever opens the new app first becomes its owner, not
    > necessarily you. Create your account right after the first deploy, or leave it out and
    > [create the owner with a script](#the-first-user).

    The package reads no environment variables, all of it are options. The names above are your choice.
    For this example:

    ```ini
    APP_URL=http://localhost:3000
    AUTH_SECRET=<random, at least 32 characters>
    JWT_SECRET=<random, at least 32 characters, another value than AUTH_SECRET>
    REDIS_URL=redis://localhost:6379
    ```

5. Wrap `next.config.ts` with `withAuth`, next to `withSequential`:

    ```ts
    import { withSequential } from "@caidant/sequential/next";
    import { withAuth } from "@caidant/sequential-auth/next";

    export default withSequential(withAuth(nextConfig, { auth: "./auth-server" }), {
        sequential: "./sequential",
    });
    ```

    This serves the auth API and creates a `proxy.ts`, see [below](#what-withauth-does).

6. Deploy and promote the schema, as for every change of a sequential schema.
7. Add a [login page](#add-a-login-page), open it, and create your account: it is the owner.
8. Go through the [security checklist](./security.md) before going live.

## Add a login page

`app/login/page.tsx`, which is the default [`pages.signIn`](./configuration.md#pages). As long as there
never was a user, it is the setup page, afterwards the login:

```tsx
"use client";

import { newAuthReact } from "@caidant/sequential-auth/react";
import type { auth } from "@/auth";

const { useSession, useFirstUser, useCreateFirstUser, useLogin, useLogout } =
    newAuthReact<typeof auth>();

export default function LoginPage() {
    const { status, user } = useSession();
    const firstUser = useFirstUser();
    const create = useCreateFirstUser();
    const login = useLogin();
    const logout = useLogout();

    if (status === "loading" || firstUser.loading) {
        return null;
    }

    if (user) {
        return <button onClick={() => logout.run()}>Log out {user.email}</button>;
    }

    const setup = firstUser.data?.available ?? false;
    const action = setup ? create : login;

    return (
        <form
            action={async form => {
                const result = await action.run({
                    email: String(form.get("email")),
                    password: String(form.get("password")),
                });
                if (!result && setup) {
                    // someone else might have been first
                    await firstUser.reload();
                }
            }}
        >
            <h1>{setup ? "Create the owner account" : "Log in"}</h1>
            <input name="email" type="email" required />
            <input name="password" type="password" required />
            <button disabled={action.pending}>{setup ? "Create account" : "Log in"}</button>
            {action.error && <p>{action.error.message}</p>}
        </form>
    );
}
```

Once logged in, the reads, publishes and live hooks of sequential which go over HTTP run with the
scopes of the user. On the server, see [Login and sessions](./sessions.md#on-the-server).

## The first user

With `firstUser: true`, a tenant which never had a user lets whoever comes first register as its owner:

- No verification and no email: the user has the role `owner` and `emailVerified: false`. The result is the
  one of a login, so [required 2FA](./two-factor.md#require-it) applies
- If the tenant does not exist yet, it is created
- Closed for good once the tenant had a user, however they were created and also if all of them were deleted.
  Closed as well while the tenant has an invitation
- Over HTTP: `GET first-user` answers `{ available }`, `POST first-user` takes `email, password, name?, fields?`
  and fails with `first_user_closed`
- For an app with more than one tenant, say for which ids: `firstUser: tenantId => tenantId === "main"`. See
  [best practices](./best-practices.md#in-production)

Without it, or instead of it, trusted code creates the first owner, e.g. in a script:

```ts
import { authServer } from "./auth-server";

await authServer.admin.createTenant("main", {
    email: "you@example.com",
    password: "the password of the owner",
});
```

Without `password`, an invitation as owner is sent to the address instead. See [Tenants](./tenants.md).

## What `withAuth` does

`withAuth(nextConfig, options)` takes a config or a function which returns one, and can wrap `withSequential`
or be wrapped by it. It keeps redis out of the bundle and writes:

| File | |
| ---- | --- |
| `app/api/auth/[...auth]/route.ts` (`src/app` if present) | The auth API. Written on every start and ignored by git, don't edit it. A file there which `withAuth` did not generate is never overwritten: the start fails instead |
| `proxy.ts`, next to `app` | Only if the project has no `proxy` or `middleware` file: [renews access tokens](./sessions.md#renew-the-token-before-rendering) before pages render. Created once and yours from then on, commit it |

| Option     | Default       | |
| ---------- | ------------- | --- |
| `auth`     | required      | The module which exports `authServer`, relative to the project |
| `basePath` | `"/api/auth"` | Where the API is served. Set the same as `basePath` of `auth.server` and of `newAuthReact`; if it differs from the server's, the route fails with an error which says so |
| `proxy`    | `true`        | `false`: no `proxy.ts` is created |

If the project has a proxy already, add the renewal to it yourself.

## Without Next.js, or by hand

`withAuth` is optional. It replaces two files which you can write yourself:

1. Serve `authServer.handlers` under `basePath`. They take a `Request` and return a `Response`. In Next.js,
   in `app/api/auth/[...auth]/route.ts`:

    ```ts
    import { authServer } from "@/auth-server";

    export const { GET, POST } = authServer.handlers;
    ```

2. Renew expired access tokens before pages render, with
   [`authServer.withFreshSession`](./sessions.md#renew-the-token-before-rendering). In Next.js 16, `proxy.ts`:

    ```ts
    import { newAuthProxy } from "@caidant/sequential-auth/next/server";
    import { authServer } from "@/auth-server";

    export const proxy = newAuthProxy(authServer);

    export const config = {
        matcher: ["/((?!_next/static|_next/image|favicon.ico|.well-known/).*)"],
    };
    ```

## Set up your coding agent

These docs are part of the package, in `node_modules/@caidant/sequential-auth/docs/`, so they always
match the installed version. Add this to the `AGENTS.md` (or `CLAUDE.md`) of your project:

```md
# Auth

This project uses `@caidant/sequential-auth`, which is not part of your training data. Before you write
or change code which uses it, read `node_modules/@caidant/sequential-auth/docs/index.md` and the pages
it points to for your task. Always read `node_modules/@caidant/sequential-auth/docs/best-practices.md`.
```
