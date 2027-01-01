0.2.0 (unreleased)
======

*   (breaking) Rename the package from `@jesko-plitt/sequential-auth` to `@caidant/sequential-auth`. To upgrade, replace the dependency, all imports (also of `/next`, `/next/server`, `/react` and `/providers`) and the paths in your `AGENTS.md`. Change the import in your `proxy.ts` too: `withAuth` creates it only once and does not update it. The generated route of the auth API is updated on the next start.
*   (breaking) The peer dependency is `@caidant/sequential` 0.3 instead of `@jesko-plitt/sequential`. To upgrade, update both packages at the same time.
*   (improvement) Publish the package on npmjs.com instead of GitHub Packages. The registry and token of GitHub Packages are no longer needed in your `.npmrc`.
*   (improvement) License the package under Apache-2.0. The text is in `LICENSE`, which is part of the npm package.


0.1.2
======

*   (bug) Fix loading the package without a bundler, e.g. in Node.js, Vitest or eve: it failed with `Cannot find module`, as the imports in the built files had no file extension. This needs `@jesko-plitt/sequential` 0.2.1, which fixes the same.


0.1.1
======

*   (improvement) Allow `@jesko-plitt/sequential` 0.2 as peer dependency, next to 0.1.


0.1.0
======

*   (feature) Add `defineAuth()`, which returns the events and projections for users, credentials, sessions, roles and
    invitations of a `@jesko-plitt/sequential` app, with custom `userFields`, scopes and roles.
*   (feature) Add `auth.server()` with HTTP handlers under `/api/auth`, `getSession()`, `withFreshSession()`, `call()` and
    `admin` for trusted code, including `admin.createTenant()`.
*   (feature) Log in with email and password, with short lived access tokens which sequential accepts, renewed with a
    revocable refresh token.
*   (feature) Open or invitation-only registration, where the password is chosen with the link of the verification
    email, password reset and confirmed change of the email address. Emails are sent by the `sendEmail` hook of the
    app.
*   (feature) Two-factor authentication with TOTP and recovery codes, optional or required with the option
    `twoFactor.required`, for all users or per tenant, user or scope.
*   (feature) Log in with Google, Microsoft, GitHub or any OpenID Connect provider, and link providers to existing users.
*   (feature) User management with the roles `owner`, `admin` and `member`, roles of the app and roles which are created
    at runtime from assignable scopes. Deleting a user removes their personal data from the event log.
*   (feature) Add `@jesko-plitt/sequential-auth/next` with `withAuth()`, which generates the route of the auth API and a
    `proxy.ts`, and `@jesko-plitt/sequential-auth/next/server` with `newAuthProxy()` and `newAuthRoute()`.
*   (feature) Add the option `firstUser`, `GET`/`POST first-user`, `useFirstUser()` and `useCreateFirstUser()`: while a
    tenant never had a user, the first one can register as its owner.
*   (feature) Rate limits and single-use tokens stored in Redis or Upstash.
*   (feature) Add `@jesko-plitt/sequential-auth/react` with `newAuthReact()`: `useSession()`, which keeps the access token
    fresh, and a hook for every endpoint.
*   (feature) Add the option `claims` of `auth.server()`: more claims for the access token and the `caller` of `getSession()`, e.g. for `restrict` by the teams of a user. Reserved names, like `scopes` and `superuser`, are rejected.
