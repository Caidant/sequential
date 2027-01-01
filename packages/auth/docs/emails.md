---
title: Emails
description: The emails of the auth, which your app renders and sends.
highlight: false
---

The package sends nothing itself. It calls the `sendEmail` option, and your app renders the email in its
own design and sends it with its own provider.

```ts
import type { AuthEmail } from "@caidant/sequential-auth";

const subjects = {
    verifyEmail: "Confirm your email address",
    accountExists: "You already have an account",
    resetPassword: "Reset your password",
    invite: "You are invited",
    changeEmail: "Confirm your new email address",
    emailChanged: "Your email address was changed",
} satisfies Record<AuthEmail["type"], string>;

export async function sendEmail(email: AuthEmail) {
    await mailer.send({
        to: email.to,
        subject: subjects[email.type],
        text: `${subjects[email.type]}:\n${email.url}`,
    });
}

// your email provider
declare const mailer: {
    send(message: { to: string; subject: string; text: string }): Promise<void>;
};
```

## Types

Every email has `type`, `tenantId`, `to` and `url`.

| `type`          | Sent when                                             | `url` opens           | Also has                              |
| --------------- | ----------------------------------------------------- | --------------------- | ------------------------------------- |
| `verifyEmail`   | Someone [registers](./registration.md#registration-form) | `pages.verifyEmail` | `token`, `name`, `expiresAt`          |
| `accountExists` | Someone registers with, or changes to, the address of a user | `pages.signIn` |                                       |
| `resetPassword` | A user [forgot their password](./registration.md#forgotten-passwords) | `pages.resetPassword` | `token`, `name`, `expiresAt` |
| `invite`        | Someone is [invited](./registration.md#invitations)   | `pages.invite`        | `token`, `roles`, `invitedBy`, `expiresAt` |
| `changeEmail`   | A user changes their address. Sent to the new one     | `pages.changeEmail`   | `token`, `name`, `expiresAt`          |
| `emailChanged`  | The address was changed. Sent to the previous one     | `pages.signIn`        | `name`, `newEmail`                    |

- `expiresAt` is a `Date`, `name` is `string | null`
- Emails are sent without delaying the response, except `invite`. On Vercel the function is kept alive with
  `waitUntil` until `sendEmail` has resolved
- `invitedBy` is `{ id, email, name }`, or null if trusted code invited
- `roles` contains names of roles of the code and ids of runtime roles
- The urls are built from `baseUrl` and [`pages`](./configuration.md#pages)

## Writing them

- `name`, and the name of `invitedBy`, were typed in by users. Escape them in HTML
- `verifyEmail`: say that it can be ignored by someone who did not sign up
- `emailChanged`: say whom to contact if the user did not change their address

## If sending fails

- `invite`: the request fails with `email_failed`
- All others: the error goes to `onError` and the request answers as if the email was sent, so that the
  answer does not tell whether an address has a user
