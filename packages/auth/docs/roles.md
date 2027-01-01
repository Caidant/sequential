---
title: Roles and scopes
description: Define what exists to be allowed, group it into roles, and let tenants create their own roles.
highlight: false
---

- A **scope** is one permission, e.g. `todos:write`. Sequential checks them for events and projections
- A **role** is a set of scopes. Users have roles, and get the scopes of all of them

## Define them

```ts
import { defineAuth } from "@caidant/sequential-auth";

export const auth = defineAuth({
    scopes: {
        "todos:read": { assignable: true },
        "todos:write": { assignable: true },
        "billing:manage": {},
    },
    roles: {
        member: { scopes: ["todos:read", "todos:write", "auth:users:read"] },
        accountant: { scopes: ["billing:manage", "auth:users:read"] },
    },
});
```

The scopes are then used in the permissions of your events and projections, e.g.
`permissions: { publish: ["todos:write"] }`.

## Built-in scopes

| Scope               | Allows                                                  | Assignable |
| ------------------- | ------------------------------------------------------- | ---------- |
| `auth:users:read`   | Reading `authUsers`                                     | yes        |
| `auth:users:invite` | Inviting, reading `authInvites` and `authRoles`         | yes        |
| `auth:users:update` | Changing roles and fields of users, disabling, enabling, reading `authRoles` | yes |
| `auth:users:delete` | Deleting users                                          | yes        |
| `auth:roles:read`   | Reading roles                                           | yes        |
| `auth:roles:manage` | Creating, changing and deleting runtime roles           | yes        |
| `auth:owner`        | Marks owners                                            | no         |

They are exported as `AUTH_SCOPES`. Scopes of the app cannot start with `auth:`.

## Built-in roles

| Role     | Scopes                          | Can be replaced in `roles` |
| -------- | ------------------------------- | -------------------------- |
| `owner`  | all                             | no                         |
| `admin`  | all except `auth:owner`         | yes                        |
| `member` | none                            | yes                        |

## Runtime roles

Tenants create further roles from the scopes with `assignable: true`, with the scope `auth:roles:manage`:

```ts
const create = useCreateRole();
const result = await create.run({ name: "Editors", scopes: ["todos:read", "todos:write"] });
// result.role: { id, name, scopes, builtIn: false }
```

| Endpoint            | Input                  |                                              |
| ------------------- | ---------------------- | -------------------------------------------- |
| `GET roles`         |                        | `{ roles, assignableScopes }`, also with the roles of the code (`builtIn: true`) |
| `POST roles`        | `name, scopes`         | Creates one                                  |
| `POST roles/update` | `id, name?, scopes?`   | Changes one                                  |
| `POST roles/delete` | `id`                   | Deletes one. Its users lose its scopes       |

- `user.roles` contains the name of a role of the code and the `id` of a runtime role
- Names are unique in the tenant, ignoring case, also against the roles of the code
- Roles of the code cannot be changed at runtime
- If a scope loses `assignable`, runtime roles stop giving it

## Who can grant what

Over HTTP, with the scopes the acting user has at that moment:

- A role can only be assigned, invited with, created, changed or deleted by who has **all** its scopes
- A user can only be changed, disabled or deleted by who has **all** scopes of that user
- So an `admin` cannot make anyone `owner`, and nobody can give themselves more

Otherwise the request fails with `forbidden`, or `scope_not_assignable` for a scope which runtime roles
cannot have.

## The last owner

A tenant always has at least one user with the role `owner` who is not disabled. Demoting, disabling or
deleting the last one fails with `last_owner`, also for trusted code and for concurrent requests.

## When a change applies

The scopes are resolved from the roles whenever an access token is issued and on every `getSession`. A
token which was issued before keeps its scopes until it expires, see
[best practices](./best-practices.md#what-to-know).
