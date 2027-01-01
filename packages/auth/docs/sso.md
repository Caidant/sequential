---
title: SSO
description: Log in with Google, Microsoft, GitHub or any OpenID Connect provider.
highlight: false
---

## Set up

1. Add the providers to the options:

    ```ts
    import { github, google, microsoft, oidc } from "@caidant/sequential-auth";
    import { auth } from "./auth";
    import { sq } from "./sequential";

    export const authServer = auth.server(sq, {
        // ...the other options
        secret: process.env.AUTH_SECRET,
        jwtSecret: process.env.JWT_SECRET,
        baseUrl: process.env.APP_URL,
        redis: { url: process.env.REDIS_URL },
        tenant: () => "main",
        sendEmail: () => {},
        providers: [
            google({
                clientId: process.env.GOOGLE_CLIENT_ID,
                clientSecret: process.env.GOOGLE_CLIENT_SECRET,
            }),
            microsoft({
                clientId: process.env.MICROSOFT_CLIENT_ID,
                clientSecret: process.env.MICROSOFT_CLIENT_SECRET,
                tenant: process.env.MICROSOFT_TENANT_ID,
            }),
            github({
                clientId: process.env.GITHUB_CLIENT_ID,
                clientSecret: process.env.GITHUB_CLIENT_SECRET,
            }),
            oidc({
                id: "company",
                name: "Company login",
                issuer: "https://login.example.com",
                clientId: process.env.OIDC_CLIENT_ID,
                clientSecret: process.env.OIDC_CLIENT_SECRET,
            }),
        ],
    });
    ```

2. Register the [redirect URI](#redirect-uris) in the console of each provider.
3. Link to the provider. It is a navigation of the browser, not a `fetch`:

    ```tsx
    <a href={ssoUrl("google", { returnTo: "/dashboard" })}>Log in with Google</a>
    ```

    `ssoUrl` is returned by [`newAuthReact`](./react.md), and is `/api/auth/sso/google?returnTo=%2Fdashboard`.
    `useProviders()` lists the configured providers as `{ id, name }`.

## Redirect URIs

```
{baseUrl}{basePath}/sso/{id}/callback
```

For example `https://app.example.com/api/auth/sso/google/callback`. With a `baseUrl` per tenant, each
resulting url has to be registered.

## Provider consoles

| Provider  | Where to create the client                                                    | Notes |
| --------- | ----------------------------------------------------------------------------- | ----- |
| Google    | Google Cloud console, APIs & Services, Credentials: OAuth client ID, type "Web application" | Add the URI to "Authorized redirect URIs" |
| Microsoft | Microsoft Entra admin center, App registrations: platform "Web"               | Pass the directory (tenant) id as `tenant` if only your organization logs in. Add the optional claim `xms_edov` to the ID token, else [addresses count as unverified](#microsoft) |
| GitHub    | Settings, Developer settings, OAuth Apps                                      | One callback URL per app. The primary verified address is used |
| Other     | A confidential client with the authorization code flow and PKCE               | `issuer` has to serve `/.well-known/openid-configuration` |

## Options

All factories take `clientId`, `clientSecret`, and optionally `id`, `name`, `scopes` and `autoLink`.

| Factory     | Default `id` | Default `scopes`          | Additional options |
| ----------- | ------------ | ------------------------- | ------------------ |
| `google`    | `google`     | `openid email profile`    | |
| `microsoft` | `microsoft`  | `openid email profile`    | `tenant`: a directory id, or `"common"` (default), `"organizations"`, `"consumers"`. `trustEmail`, default `false`, see [Microsoft](#microsoft) |
| `github`    | `github`     | `read:user user:email`    | `url` and `apiUrl` for GitHub Enterprise Server |
| `oidc`      | required     | `openid email profile`    | `issuer` and `name` (required), `clientAuth`: `"client_secret_post"` (default) or `"client_secret_basic"`, `trustEmail`: whether `email_verified` is believed, default `true` |

The `id` is part of the urls and stored with linked accounts. Don't change it later.

## Microsoft

The `email` claim of Entra is whatever an admin wrote into the directory, so by default:

- An address is verified only if the token has `xms_edov: true`, also with a directory id as `tenant`
- `autoLink` is `false`. It can be turned on with a directory id, and is always off for `"common"`,
  `"organizations"` and `"consumers"`

`trustEmail: true` counts the addresses of a directory id as verified without `xms_edov`. Only set it if
nobody can put an address into that directory which is not theirs.

## What a login with a provider does

In this order:

1. The provider account is linked to a user: that user is logged in, whatever its address is now
2. It came with an [invitation](./registration.md#invitations): the invited user is created, if the provider
   says that the invited address is verified. Else the login fails with `email_not_verified` or
   `email_mismatch`
3. A user has the same address: see [existing users](#existing-users)
4. Nobody has the address: with `registration: "open"` and a verified address a user is created, else
   the login fails with `registration_closed` or `email_not_verified`

Users with [2FA](./two-factor.md#log-in) are asked for their code in every case, and users who
[have to set it up](./two-factor.md#require-it) are sent to `pages.twoFactorSetup` first. Then the browser is sent
to `returnTo`, which has to be a path of the app and is `/` otherwise.

A failed login redirects to `pages.signIn` with `?error=<code>`, a [code](./http-api.md#errors) like
`account_exists` or `sso_failed`.

## Existing users

A provider account is linked to the existing user with the same address only if all of this is true:

- the provider has `autoLink`, which is the default except for [`microsoft`](#microsoft) and for `oidc` with
  `trustEmail: false`
- the provider says that the address is verified
- the address of the user is verified in the app

Otherwise the login fails with `account_exists`, or `email_not_verified`. The user logs in as before and
links the provider themselves.

## Link and unlink

A logged in user connects a provider, whatever its address is. Both need a
[reauthentication](./sessions.md#reauthentication):

```ts
const link = useLinkProvider();
const result = await link.run({ provider: "github", password, returnTo: "/settings" });
if (result) {
    location.assign(result.url);
}
```

```ts
const unlink = useUnlinkProvider();
await unlink.run({ provider: "github", password });
```

- `useIdentities()` returns `{ hasPassword, providers }` of the user
- A provider account which belongs to another user fails with `identity_in_use`
- A user without password cannot unlink their last provider: `last_login_method`
- A [password reset](./registration.md#forgotten-passwords) unlinks all providers
