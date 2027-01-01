# Agent instructions

This is a Turborepo monorepo: the framework is in `packages/sequential`, users and login on top of it in
`packages/auth`, the docs site in `packages/docs`.

## Tests

Cover your code with meaningful tests, so that future changes cannot introduce errors unnoticed.

- Every new behaviour and every bug fix comes with a test which fails without it
- Test what matters to a user of the framework (stored data, errors, concurrency, failures), not
  implementation details
- Cover the failure and edge cases, not only the happy path

## Docs

`packages/sequential/docs/*.md` is the documentation of the framework, and the only place for it. The same goes for
`packages/auth/docs/*.md` and the auth package; everything below applies to both, with the paths of the package you
change. The same files are
shipped in the npm package (agents of users read them from `node_modules`) and rendered as the docs site by
`packages/docs`. The README of the package only links to them.

**Before you finish a change to `packages/sequential` or `packages/auth`, update the docs in the same change, without being asked**, if a
user of the framework can notice it: API, types, behaviour, defaults, setup, configuration, errors, limits, generated
routes. This includes bug fixes which make a sentence in the docs wrong. Search the docs for what you changed, it is
often mentioned on more than one page.

| Change                       | Also update                                                        |
| ---------------------------- | ------------------------------------------------------------------ |
| Anything a user can notice   | the page of the topic, `docs/index.md` lists them                  |
| A new topic                  | a new page, listed in `docs/meta.json`, `docs/index.md` and README |
| A new pitfall or safe default | `docs/best-practices.md`                                          |
| A feature worth advertising, or a change to one | `highlight` in the frontmatter of its page, see below |
| Internals only               | at most "Design Decisions" in the README                           |

The start page of the docs site is for developers and technical managers deciding whether to use the framework. Its
features are the `highlight` (`title` and `text`) in the frontmatter of the docs pages. Set it if the page is a reason
to pick the framework, else `highlight: false`, and rewrite it when the feature changes. Its code examples are cut out
of `installation.md` and `react.md`, the rest is in `packages/docs/app/(home)/page.tsx`.

How to write them:

- They are read by developers and by agents without any other context: state facts precisely, with the exact names,
  and with code which compiles
- Keep them compact. Prefer tables, short bullet points and code over prose. One fact is written in one place, link
  to it elsewhere
- Put the common case first and details, edge cases and alternatives after it
- Remove or rewrite text which is outdated, don't append notes to it
- Plain markdown without JSX, with `title`, `description` and `highlight` as frontmatter, and relative links to `.md` files

## Changelog

`packages/sequential/CHANGELOG.md` and `packages/auth/CHANGELOG.md` are the version histories of the packages, and are
shipped in their npm packages. Releases are tagged `v1.2.3` (sequential) and `auth-v1.2.3` (auth).
`packages/docs` has no changelog.

**Before you finish a change to a package, add it to the changelog of that package in the same change, without being
asked**, if a user of the package can notice it. Internals, tests, refactorings and changes to the docs only get no
entry. A new package gets its own `CHANGELOG.md`.

One section per version, the newest first:

```markdown
1.3.0 (unreleased)
======

*   (feature) Add `someFunction()`.
*   (bug) Fix the return type of `otherFunction()`.


1.2.1
======
```

- Add to the version marked `(unreleased)`. If there is none, create it above the last version
- Its number follows semver from the last released version, so raise it if your change needs a bigger bump. Before
  1.0.0, breaking changes and features raise the minor, everything else the patch
- One bullet per change, starting with `(feature)`, `(improvement)`, `(bug)` or `(breaking)`. Write what is different
  for the user, with the exact names, not how it was implemented. `(breaking)` says what they have to do to upgrade
- If an unreleased change is changed again or reverted, rewrite or remove its bullet
- Released versions are not edited. Only a release removes `(unreleased)` and sets the `version` in `package.json`

## Checks

The tests need Postgres, Redis and S3, see `compose.yaml`. They share the Postgres with development, but
only use databases prefixed with `test_`, as they drop tables. Only one test run uses it at a time,
another one waits.

```bash
docker compose up -d --wait
```

Before a change is finished, all of these have to pass (from the root, they run in all packages):

```bash
pnpm test
```

```bash
pnpm lint
```

```bash
pnpm build
```
