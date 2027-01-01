---
title: Registration and invitations
description: Let people sign up with their email address, or invite them.
highlight: false
---

| `registration`         | Who gets an account                                                            |
| ---------------------- | ------------------------------------------------------------------------------ |
| `"invite"` (default)   | Who is invited, and users created by `authServer.admin.createUser`             |
| `"open"`               | Also everyone who registers with the form or with an [SSO provider](./sso.md)  |

## Registration form

1. The form calls `POST register`:

    ```ts
    const register = useRegister();
    await register.run({ email, name: "Ada", fields: { department: "R&D" } });
    ```

    It answers `{ status: "ok" }` and sends [`verifyEmail`](./emails.md). If the address has a user
    already, the answer is the same and `accountExists` is sent instead (nothing for a disabled user),
    so the form does not tell who has an account. Show "Check your inbox".

2. The link opens `pages.verifyEmail` with `?token=`. That page asks for the password and calls
   `POST register/confirm`:

    ```ts
    const confirm = useConfirmRegistration();
    await confirm.run({ token, password });
    ```

    This creates the user with the `defaultRoles` and a verified address, and logs them in.

- Nothing is stored before the link is opened. The link is valid for `ttl.registration` and works once
- The password is chosen with the link and not before, so that nobody can register with the address of
  someone else and know the password of the account
- `register/confirm` is a `POST`, so mail scanners which open links don't use the link up
- `fields` can contain the [user fields](./users.md#custom-fields) which users may write

## Invitations

Inviting needs the scope `auth:users:invite`, and the inviter needs all scopes of the roles they invite
with.

1. Invite, which sends the [`invite`](./emails.md) email:

    ```ts
    const invite = useInvite();
    await invite.run({ email: "grace@example.com", roles: ["member"] });
    ```

2. The link opens `pages.invite` with `?token=`. That page can show what it is for:

    ```ts
    const lookup = useLookupInvite();
    const invitation = await lookup.run({ token }); // { email, roles, expiresAt }
    ```

3. Accept it with a password, which creates the user and logs them in, or with an SSO provider:

    ```ts
    const accept = useAcceptInvite();
    await accept.run({ token, password, name: "Grace" });
    ```

    ```tsx
    <a href={ssoUrl("google", { invite: token, returnTo: "/" })}>Accept with Google</a>
    ```

The user gets the address and the roles of the invitation. With a provider, the provider has to say that
the invited address is verified and belongs to the account, else the login fails with `email_not_verified`
or `email_mismatch`.

## Rules of invitations

- Valid for `ttl.invite`, once
- A new invitation for an address replaces the previous one
- An address which has a user cannot be invited: `email_taken`
- The invitations of an address are closed once a user gets the address in any way: registration, SSO,
  `admin.createUser` or a change of their address
- An invitation stops working if its inviter is disabled, deleted or loses a scope of the invited roles
- If the email cannot be sent, inviting fails with `email_failed`
- Open invitations are the projection `authInvites`, readable with `auth:users:invite`
- Revoke one with `POST invites/revoke` and `{ inviteId }`

Trusted code invites with `authServer.admin.invite(tenantId, { email, roles })` and revokes with
`authServer.admin.revokeInvite(tenantId, inviteId)`.

## Forgotten passwords

1. `POST password/forgot` with `{ email }` sends [`resetPassword`](./emails.md). The answer is the same for
   unknown addresses and disabled users, which get nothing
2. The link opens `pages.resetPassword` with `?token=`, which calls `POST password/reset` with
   `{ token, password }`
3. All sessions of the user end and all their linked [SSO providers](./sso.md) are unlinked, as whoever had
   access to the account might have linked their own. The reset does not log in: send the user to the login
   page, where 2FA still applies

The link is valid for `ttl.passwordReset` and until the password of the user changes. Users without a
password (SSO, `admin.createUser`) set their first one this way.
