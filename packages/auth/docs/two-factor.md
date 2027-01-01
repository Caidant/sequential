---
title: Two-factor authentication
description: TOTP codes from an authenticator app, with recovery codes.
highlight: false
---

Optional by default: users turn it on for themselves, and the app can [require it](#require-it). It works with any TOTP app (6 digits, 30 seconds, SHA1) and needs no
configuration. A code is accepted once.

## Turn it on

1. Get a secret. Needs a [reauthentication](./sessions.md#reauthentication):

    ```ts
    const setup = useSetupTwoFactor();
    const result = await setup.run({ password });
    // result.uri: an otpauth:// uri, render it as a QR code
    // result.secret: to type into the app by hand
    ```

2. Confirm that the app works, with a code of it:

    ```ts
    const enable = useEnableTwoFactor();
    const result = await enable.run({ code });
    // result.recoveryCodes: 10 codes, show them now. They cannot be read again
    // result.session: the new session of the user
    ```

2FA is on only after the second step. All sessions of the user end, and the response logs them in again.

## Log in

A login of such a user returns a challenge instead of a session:

```ts
const login = useLogin();
const verify = useVerifyTwoFactor();

const result = await login.run({ email, password });
if (result?.status === "two_factor_required") {
    // ask for the code, then
    await verify.run({ challenge: result.challenge, code });
}
```

- `code` is a code of the app or a recovery code
- The challenge is valid for `ttl.twoFactor`, and until the credentials of the user change: a password
  change or reset, an unlinked provider, or a logout of all sessions
- After a login with an [SSO provider](./sso.md), the browser is sent to `pages.twoFactor` with
  `?returnTo=` and the challenge is in a cookie: call `verify.run({ code })` there, then navigate to
  `returnTo`

## Recovery codes and turning it off

| Task                                  | Endpoint                  | Input                  |
| ------------------------------------- | ------------------------- | ---------------------- |
| Replace the recovery codes by new ones | `POST 2fa/recovery-codes` | `code`, the password is not enough |
| Turn 2FA off                          | `POST 2fa/disable`        | `code`, the password is not enough |
| Turn it off for a user who lost app and codes | `authServer.admin.disableTwoFactor(tenantId, userId)` | trusted code |

Each recovery code works once, in any case and with or without the `-`.

## Require it

```ts
auth.server(sq, {
    // ...
    twoFactor: {
        required: true,
        // or per user, e.g. for who manages others:
        // required: ({ tenantId, user, scopes }) => scopes.includes("auth:users:update"),
    },
});
```

A function gets `tenantId`, `user` and the `scopes` of their roles, and can be async. It is asked at every
login and on every request of a user without 2FA, so keep it fast. If it throws, nobody it was asked about
gets in.

A user for whom it is required and who has no 2FA gets no session and no tokens. Every way to log in
(password, registration, invitation, SSO) ends with a challenge instead, which only allows to set 2FA up:

| Login with                                          | The challenge                                               |
| --------------------------------------------------- | ----------------------------------------------------------- |
| `login`, `register/confirm`, `invites/accept`       | In the result: `{ status: "two_factor_setup_required", challenge }`. Pass it to `2fa/setup` and `2fa/enable` |
| An SSO provider                                     | In a cookie. The browser is sent to `pages.twoFactorSetup` with `?returnTo=`. Leave `challenge` out |

No reauthentication is needed with it, and `2fa/enable` logs the user in. One component covers both:

```tsx
"use client";

import { useState } from "react";
import { useEnableTwoFactor, useSetupTwoFactor } from "./auth-client";

/** `challenge` of the login result. Without one on the page `pages.twoFactorSetup`, after SSO */
export function RequiredTwoFactor(props: { challenge?: string; onDone: () => void }) {
    const setup = useSetupTwoFactor();
    const enable = useEnableTwoFactor();
    const [uri, setUri] = useState<string | null>(null);
    const [code, setCode] = useState("");
    const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
    const challenge = props.challenge === undefined ? {} : { challenge: props.challenge };

    if (recoveryCodes) {
        return (
            <>
                <p>Store these recovery codes, they are shown once:</p>
                <pre>{recoveryCodes.join("\n")}</pre>
                <button onClick={props.onDone}>Continue</button>
            </>
        );
    }

    if (!uri) {
        return (
            <>
                <p>This app needs two-factor authentication.</p>
                <button
                    disabled={setup.pending}
                    onClick={async () => {
                        const result = await setup.run(challenge);
                        if (result) setUri(result.uri);
                    }}
                >
                    Set it up
                </button>
                {setup.error && <p role="alert">{setup.error.code}</p>}
            </>
        );
    }

    return (
        <form
            onSubmit={async event => {
                event.preventDefault();
                const result = await enable.run({ ...challenge, code });
                if (result) setRecoveryCodes(result.recoveryCodes);
            }}
        >
            {/* render it as a QR code */}
            <code>{uri}</code>
            <input value={code} onChange={event => setCode(event.target.value)} />
            <button disabled={enable.pending}>Confirm</button>
            {enable.error && <p role="alert">{enable.error.code}</p>}
        </form>
    );
}
```

Render it when `useLogin` returns `two_factor_setup_required`, and on `pages.twoFactorSetup`. `useSession` is
`"authenticated"` as soon as `enable.run` has succeeded, so don't unmount it because of that before the user
has seen the recovery codes.

- The challenge is valid for `ttl.twoFactorSetup` (10 minutes), until the credentials of the user change, and
  never once 2FA is on. Of two enrollments at the same time, one succeeds
- SSO: a provider which would be [linked automatically](./sso.md) is linked once 2FA is set up
- Requiring it later, or giving a user a role which requires it, ends their access: `getSession` returns null,
  `refresh` fails and they set it up at their next login. Access tokens which were issued before keep working
  on sequential's own routes [until they expire](./sessions.md#when-revoking-takes-effect)
- `2fa/disable` fails with `two_factor_enforced` while it is required.
  `authServer.admin.disableTwoFactor` still works, the user sets it up again at their next login

## Errors

| Code                         | When                                        |
| ---------------------------- | ------------------------------------------- |
| `two_factor_enforced`        | `2fa/disable` while 2FA is required for the user |
| `invalid_code`               | Wrong or already used code                  |
| `invalid_token`              | The challenge expired or was used up: log in again |
| `rate_limited`               | Too many attempts, see [`verifyPerUser`](./configuration.md#ratelimits) |
| `two_factor_already_enabled` | `2fa/setup` while it is on                  |
| `two_factor_not_set_up`      | `2fa/enable` without `2fa/setup` before     |
| `two_factor_not_enabled`     | An endpoint which needs it to be on         |

Secrets are stored encrypted and recovery codes hashed. `user.twoFactorEnabled` tells whether a user has it.
