---
title: Tenants
description: Users belong to a tenant of sequential. Create tenants and resolve the one of a request.
highlight: false
---

Users, roles, invitations and sessions belong to one tenant of sequential and are stored in its
database. The same email address in two tenants is two unrelated users, with their own password, 2FA and
roles. A session of one tenant is worth nothing in another.

## Resolve the tenant

The `tenant` option returns the id of the tenant of a request, or null. An id has at most 60 letters,
numbers, `_` or `-`.

One tenant for the whole app:

```ts
tenant: () => "main",
```

One per subdomain, e.g. `acme.example.com`. Emails and SSO then need the matching `baseUrl`:

```ts
baseUrl: tenantId => `https://${tenantId}.example.com`,
tenant: request => {
    const host = request.headers.get("host") ?? "";
    return host.endsWith(".example.com") ? host.slice(0, -".example.com".length) : null;
},
```

- Read the `host` header. With `getSession(await headers())` the request is built from the headers
- If the tenant is known otherwise, e.g. from a path param, pass it:
  `authServer.getSession(await headers(), { tenantId })`. `authServer.call` takes it in its options
- If tenants share one host, they share the cookies: a browser is logged into one of them at a time.
  Put the tenant into the links of the emails with `{tenantId}` in [`pages`](./configuration.md#pages)

## Create a tenant

Requests for a tenant which does not exist answer `unknown_tenant` (404) and create nothing. The one exception
is [`firstUser`](./installation.md#the-first-user), for the ids it allows. Otherwise trusted code creates it together with its first owner, after the schema with the auth is deployed and promoted:

```ts
// with a password: the owner can log in right away
const { userId } = (await authServer.admin.createTenant("acme", {
    email: "ada@example.com",
    password,
    name: "Ada",
})) as { userId: string };

// without: an invitation as owner is sent to the address
const { inviteId } = (await authServer.admin.createTenant("acme", {
    email: "ada@example.com",
})) as { inviteId: string };
```

It fails with `tenant_exists` if the tenant has users. A tenant which exists in sequential without users
can get its first owner the same way.

Every tenant keeps at least one owner who is not disabled, see
[the last owner](./roles.md#the-last-owner).
