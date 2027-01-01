---
title: Users
description: Read and manage the users of a tenant, and add your own fields to them.
highlight: false
---

## A user

| Field              | Type             |                                               |
| ------------------ | ---------------- | --------------------------------------------- |
| `id`               | `string`         | UUID, the `sub` of the access token           |
| `email`            | `string`         | Lowercase, unique in the tenant               |
| `name`             | `string \| null` |                                               |
| `roles`            | `string[]`       | Names of roles of the code, ids of runtime roles, see [roles](./roles.md) |
| `disabled`         | `boolean`        |                                               |
| `emailVerified`    | `boolean`        |                                               |
| `twoFactorEnabled` | `boolean`        |                                               |
| `createdAt`        | `string`         | ISO date                                      |

And your [custom fields](#custom-fields). Passwords and other credentials are not part of it.

## Read users

Users are the projection `authUsers`, readable with the scope `auth:users:read`, with everything sequential
offers for a projection: filters, pagination, live hooks and references from your own projections.

```ts
const admins = await sq.getAll(session.tenantId, session.caller, "authUsers", {
    filter: { roles: { contains: ["admin"] } },
});
```

A field of your own projections references a user as `{ projection: "authUsers" }`. Who reads it with
that reference resolved needs `auth:users:read` too.

## Manage users

| Task                     | Endpoint             | Input                      | Scope               | Trusted code, on `authServer.admin` |
| ------------------------ | -------------------- | -------------------------- | ------------------- | ----------------------------------- |
| Create                   | [invite](./registration.md#invitations) |          | `auth:users:invite` | `createUser(tenantId, input)`       |
| Change name and fields   | `POST users/update`  | `userId, name?, fields?`   | `auth:users:update` | `updateUser(tenantId, userId, input)` |
| Change roles             | `POST users/roles`   | `userId, roles`            | `auth:users:update` | `setRoles(tenantId, userId, roles)` |
| Disable                  | `POST users/disable` | `userId`                   | `auth:users:update` | `disableUser(tenantId, userId)`     |
| Enable                   | `POST users/enable`  | `userId`                   | `auth:users:update` | `enableUser(tenantId, userId)`      |
| [Delete](./personal-data.md) | `POST users/delete` | `userId`                | `auth:users:delete` | `deleteUser(tenantId, userId)`      |
| Set a password           |                      |                            |                     | `setPassword(tenantId, userId, password)` |
| Read one                 |                      |                            |                     | `getUser(tenantId, userId)`, `getUserByEmail(tenantId, email)` |

- Over HTTP, nobody can act on a user who has a scope they don't have themselves, or
  [grant one](./roles.md#who-can-grant-what)
- A disabled user cannot log in and loses their sessions. Enabling does not bring the sessions back
- `admin.*` checks nothing about the caller, but keeps unique addresses and
  [the last owner](./roles.md#the-last-owner)

```ts
const user = await authServer.admin.createUser("main", {
    email: "grace@example.com",
    roles: ["member"],
    emailVerified: true,
    fields: { department: "Navy" },
});
```

Without `password` the user sets one with [forgot password](./registration.md#forgotten-passwords). Without
`roles` they get the `defaultRoles`. `emailVerified` defaults to `false`.

## What users change themselves

| Task              | Endpoint               | Input                              |
| ----------------- | ---------------------- | ---------------------------------- |
| Name and fields   | `POST profile`         | `name?, fields?`                   |
| Password          | `POST password/change` | `currentPassword, password`, and `code` if the user has 2FA |
| Email address     | `POST email/change`    | `email`, and a [reauthentication](./sessions.md#reauthentication) |

A new address is used once it is confirmed with the link which is sent to it:

1. The link opens `pages.changeEmail` with `?token=`
2. That page calls `POST email/confirm` with `{ token }`, **with the session of the user**. Without one it
   fails with `unauthenticated` (let them log in and retry), with the session of someone else with `forbidden`
3. The previous address gets [`emailChanged`](./emails.md)

If another user has the address, `email/change` answers the same and sends that user
[`accountExists`](./emails.md).

## Custom fields

Declared in `defineAuth`, typed everywhere: the user, the session, the hooks and the projection.

```ts
export const auth = defineAuth({
    userFields: {
        department: "String|Null",
        seats: "Int",
        costCenter: { type: "String|Null", writableBy: "admin", index: true },
    },
});
```

| Option       | Default  |                                                                                   |
| ------------ | -------- | --------------------------------------------------------------------------------- |
| `type`       | required | `String`, `ID`, `Float`, `Int` or `Boolean`, with `\|Null` if it can be null      |
| `writableBy` | `"user"` | `"user"`: also the user, at registration and in their profile. `"admin"`: only with `auth:users:update`, and trusted code |
| `index`      | `false`  | Whether users can be filtered and sorted by the field                             |

- A field which was never set is `null`, or `""`, `0`, `false` if it is not nullable
- Names are letters, numbers and `_`, and neither a field above nor a reserved word of Postgres
- All fields are personal data: they are [removed with the user](./personal-data.md)
- Adding a field or changing its type or index changes the schema. The next deploy of sequential builds
  the table of the users again from the events
