---
title: Personal data
description: What is stored about a user, and how deleting a user removes it from the event log.
highlight: false
---

## Delete a user

```ts
await authServer.admin.deleteUser(tenantId, userId);
```

Or `POST users/delete` with `{ userId }` and the scope `auth:users:delete`. To let users delete their own
account regardless of their scopes, call `admin.deleteUser` with the ids of their session from your own
server code.

This ends their sessions, deletes the user and replaces their personal data with sequential's GDPR
invalidation, in the tables and **in the events of the event log**.

## What is removed

| Data                                              | Removed |
| ------------------------------------------------- | ------- |
| Email address, also previous ones                 | yes     |
| Name and all [custom fields](./users.md#custom-fields) | yes |
| Password hash, 2FA secrets, recovery code hashes  | yes     |
| Linked SSO accounts                               | yes     |
| User agents of their sessions                     | yes     |
| Their address in invitations, also open ones      | yes     |
| The random id of the user                         | no, references to it stay valid |

The address of an invitation is also removed when the invitation is revoked.

## If it fails

The deletion and the removal from the event log are separate steps. If `deleteUser` throws, call it again
with the same ids: it continues where it failed.

## Your own data

Only what this package stores is removed. What your app stores about a user is handled by your app, see
the GDPR page of the sequential docs:

- Reference users by their id in your events and projections, and read name and address from `authUsers`
- Mark personal data which you have to store in your own events as such, and invalidate it when the user
  is deleted

Also outside of this: emails your `sendEmail` has sent, your logs, backups.
