---
title: Security
description: Checklist to run the auth securely, and what it does on its own.
highlight: false
---

## Checklist

Before you go live:

- [ ] [`firstUser`](./installation.md#the-first-user) is off, or the owner exists already
- [ ] `secret` and `jwtSecret` are different random values of at least 32 characters, e.g. of
      `openssl rand -base64 32`
- [ ] The app is served over https, and `baseUrl` is its https url
- [ ] [`trustedProxies`](./configuration.md#the-ip-of-a-request) or `clientIp` fits to the hosting
- [ ] [`tenant`](./tenants.md) only returns ids you know, not whatever a request asks for
- [ ] Pages and actions check [`session.scopes`](./sessions.md) on the server, `hasScope` only hides buttons
- [ ] Only trusted roles have scopes `auth:*`, and [2FA is required](./two-factor.md#require-it) for them
- [ ] [`claims`](./sessions.md#claims-of-your-app) only returns values which your server decided on
- [ ] SSO providers which you don't trust to verify addresses have [`autoLink: false`](./sso.md#existing-users)

The reasons, and what to know about revoking access, are in the [best practices](./best-practices.md). The data
of your app is protected by the schema of sequential, see the security page of the sequential docs.

## What it does on its own

| Against             | |
| ------------------- | --- |
| Guessed passwords   | [Rate limits](./configuration.md#ratelimits) per address and IP |
| Stolen tokens       | Access tokens expire after minutes, refresh tokens are [revocable](./sessions.md) |
| Requests of other websites | The [HTTP API](./http-api.md) checks the origin of every `POST`. `authServer.call` does not |
| Admins who give themselves more | A [role](./roles.md) can only be assigned, created or changed by who has all of its scopes |
