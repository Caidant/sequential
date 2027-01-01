---
title: React hooks
description: Live reads in client components, and how they are authenticated.
highlight:
  title: "Live UI out of the box"
  text: "React hooks which update after every change. No subscriptions, cache invalidation or websocket server to build."
---

`useById`, `usePaginated`, `useAll`, `useEvents`, `useQueryAll` and `useQueryPaginated` take the arguments of the
reads and of the [queries](./queries.md) without tenant and caller, with the same types, and update after every change.
They need [Redis](./configuration.md).

```tsx
"use client";

import type { sq } from "@/sequential";
// type only, keeps the schema out of the bundle
import { newSequentialReact } from "@caidant/sequential/react";

export const { useById, usePaginated, useAll, useEvents, useQueryAll, useQueryPaginated } =
    newSequentialReact<typeof sq>({
        url: "/.well-known/sequential/subscribe",
    });

function List() {
    const lists = usePaginated("lists", {
        filter: { itemCount: { gt: 0 } },
        pagination: { perPage: 50 },
    });

    if (lists.status === "loading") return <Spinner />;
    if (lists.status === "error") return <p>{lists.error.message}</p>;
    return <Lists data={lists.data.data} />;
}
```

| `status`    | Meaning                                                                           |
| ----------- | --------------------------------------------------------------------------------- |
| `"loading"` | no result yet, also after other params or id, and while skipped                   |
| `"ready"`   | `data` is current. A lost connection reconnects and keeps the last data meanwhile |
| `"error"`   | failed for good, e.g. no permission or no valid token                             |

- a [filter with an `undefined` value](./reading.md#filters) is an `"error"` without a request. Use `skipToken`
  until the value is known
- `useEvents(projectionName, id, { limit, after, direction })` is the live [history of a row](./history.md):
  one page, which gets the new event at its top after every change of the row
- `skipToken` (same module) instead of the id (`useById`) or the params (others) does not subscribe,
  for something which is not known yet
- the server reads again after a change of the projection (of any projection if `include` is used,
  of the `projections` of a query) and only sends results which differ from the last. Many changes at
  once cause few reads
- `useAll` and `useQueryAll` fail with more than 10000 rows, and a user can have 200 live reads open, see
  [`limits`](./configuration.md)
- unexpected server errors are logged, the client only sees that the subscription failed

## Authentication

The tenant and the caller come from a JWT, and their permissions apply to everything which is sent.

| What            | How                                                                               |
| --------------- | --------------------------------------------------------------------------------- |
| Token           | `Authorization: Bearer`, else the cookie `sequential-token` (`auth.cookie`)       |
| Shared secret   | `auth.jwtSecret`, at least 32 characters: HS256, HS384, HS512                     |
| Key pair        | `auth.jwksUrl`: RS*, PS*, ES*, EdDSA. Both can be set, the algorithm decides      |
| Issuer, audience | `auth.issuer` and `auth.audience`, a string or a list: tokens need a matching `iss` and `aud`. Not checked if left out |
| Claims          | `tenantId`, `exp` (both required), `scopes` (string[]), `superuser` (boolean)     |
| Other claims    | available as `caller.claims`, for [restricting rows](./permissions.md#restricting-rows-by-claims) |
| Invalid or none | 401, the hooks show an error. Unknown projections and queries are a 400, only with a valid token |
| Expiry          | a subscription is closed at the `exp` of its token and reconnects. Renew the cookie before, else the hooks show an error |

**Set `auth.issuer` and `auth.audience` with `auth.jwksUrl`.** An identity provider often signs the tokens of
all its apps with the same keys. Without them, the token of another app is accepted if it has a
`tenantId`. An empty value, like a missing environment variable, is an error.

A browser `EventSource` cannot send headers, so the cookie of your login is the usual way. Your own
function replaces the JWT: `sq.handleSubscription(request, { resolveContext })` returning
`{ tenantId, caller }`, where the caller can have `claims`. With an `expiresAt` (`Date`) in the result,
the subscription is closed at that time.

For login, sessions and users which issue such a JWT, there is the package `@caidant/sequential-auth`
(the Auth section of the docs).
