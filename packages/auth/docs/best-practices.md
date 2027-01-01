---
title: Best practices
description: What to do, and what to know, to run the auth securely.
highlight: false
---

## In your code

- Check permissions on the server: pass `session.caller` to sequential, or check `session.scopes`.
  `hasScope` of the hooks only decides what is shown
- Use `{ superuser: true }` and `authServer.admin` only in code which decided itself that the call is
  allowed. `admin` checks nothing about the caller
- Take the tenant and the user id from the session, never from input of the client
- Check scopes, not roles. Roles change, also at runtime
- `authServer.call` has no CSRF check. Call it from server actions, which Next.js protects, or check the
  origin yourself
- Don't give the scopes `auth:*` or other powerful ones `assignable: true` without wanting every tenant
  admin to be able to put them into a role
- Don't copy personal data of users into your own events or projections. Store the user id, see
  [Personal data](./personal-data.md)

## In production

- Use different random values for `secret` and `jwtSecret`, and keep `secret`
  [unchanged](./configuration.md#options)
- Set [`trustedProxies`](./configuration.md#the-ip-of-a-request) to the number of proxies in front of the
  app, or set `clientIp`. With a wrong value clients choose their own IP and get around the rate limits per
  IP, or all clients share one
- Someone who fails to log in as a user from several IPs can lock that user out of the password login for a
  while, an accepted tradeoff for limiting distributed guessing which
  [`rateLimits.loginPerEmail`](./configuration.md#ratelimits) tunes
- Serve the app over https
- With [`firstUser`](./installation.md#the-first-user), **anyone who reaches the app before you becomes its
  owner**. Enable it only where that is fine, or open the app and create the owner right after deploying. If
  `tenant` comes from the request, use the function form with the ids you know: `firstUser: true` would let
  anyone create tenants
- [Require 2FA](./two-factor.md#require-it) at least for the users who manage others
- Resolve the tenant from something the user cannot make point to another app, e.g. a known host
- Send the emails with a text which says what happens when the link is opened, see below

## What to know

| Fact | Consequence |
| ---- | ----------- |
| **Revoking is not immediate for sequential's own routes.** An access token is a JWT, which sequential verifies without asking the database | After a logout, a password change, a role change, or after a user was disabled or deleted, a token which was issued before keeps working for up to `ttl.accessToken` (5 min), with the scopes it was issued with: for publishes, reads and live reads, e.g. a deleted admin can still read `authUsers`. `getSession` and the auth API react immediately. Check `getSession` before operations where that is too long, and lower `ttl.accessToken` to shorten the window |
| The scopes of a user are part of the access token | Browsers limit a cookie to about 4 KB. Keep the number of scopes per user moderate and their names short |
| With open registration, anyone can have a confirmation link sent to any address, with a name and user fields they typed in | The password is only chosen on the page of the link, so they get no access. Write "Ignore this if you didn't sign up" into the `verifyEmail` email |
| SSO providers with `autoLink` log into the existing user with the same verified address | Whoever controls what such a provider asserts as verified can take over accounts. Set `autoLink: false` for providers you don't trust that far, see [SSO](./sso.md#existing-users) |
| Whoever has the link of an invitation can accept it, and see the invited address and roles | Invite with as few roles as needed, and revoke invitations which went to the wrong place |
| Sequential recognizes a changed projection by the source of its `logic` | A build which minifies or otherwise rewrites the server code of this package differently each time looks like a schema change. Keep the package out of such transformations |
