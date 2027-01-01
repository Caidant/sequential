---
title: Sequential
description: Event sourcing with projections on Postgres, with permissions and live updates in React.
highlight: false
---

`@caidant/sequential` stores what happened as events and derives the data of your app from them:

- **Events** are the only thing which is written
- **Projections** are tables which are computed from events, and what you read
- **Permissions** decide per scope and per JWT claim who publishes and who reads what
- **React hooks** show the current result of a read and update after every change
- **Tenants** each have their own database, every read and write belongs to one

## Where to look

Read [how it works](./how-it-works.md) once, then the page of your task:

| I want to                                     | Page                                        |
| --------------------------------------------- | ------------------------------------------- |
| Add sequential to a project                   | [Installation](./installation.md)           |
| Set a url, secret or other setting            | [Configuration](./configuration.md)         |
| Write code which is secure and maintainable   | [Best practices](./best-practices.md)       |
| Check that my app is secure before going live | [Security](./security.md)                   |
| Record something new that can happen          | [Events](./events.md)                       |
| Store or change data which the app shows      | [Projections](./projections.md)             |
| Write data, also depending on current data    | [Publishing and commands](./publishing.md)  |
| Read, filter, sort, paginate, resolve ids     | [Reading](./reading.md)                     |
| See which events made a row what it is       | [History of a row](./history.md)            |
| Join or aggregate                             | [Queries](./queries.md)                     |
| Control who can see or do what                | [Permissions](./permissions.md)             |
| Show data in a component                      | [React hooks](./react.md)                   |
| Upload and show files                         | [Files](./files.md)                         |
| Handle a deletion request for personal data   | [Personal data (GDPR)](./gdpr.md)           |
| Change an existing schema, or ship to prod    | [Deploying](./deploying.md)                 |
| Keep the event table small                    | [Archiving events](./archiving.md)          |
| Set up scheduled jobs                         | [Cron jobs and storage](./operations.md)    |
| Use it in another framework than Next.js      | [Without Next.js](./without-nextjs.md)      |

## Entry points

| Import                         | Runs in        | Contains                                                              |
| ------------------------------ | -------------- | --------------------------------------------------------------------- |
| `@caidant/sequential`        | server         | `newSequential`, `defineEvent`, `defineProjection`, `defineQuery`, `PermissionError`, types |
| `@caidant/sequential/next`   | `next.config`  | `withSequential`                                                      |
| `@caidant/sequential/react`  | client         | `newSequentialReact`, `skipToken`                                     |
| `@caidant/sequential/files`  | client         | `uploadFile`                                                          |
