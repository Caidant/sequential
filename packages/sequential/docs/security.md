---
title: Security
description: Checklist for a secure app, what sequential checks and what is yours, and a complete example.
highlight: false
---

Everything is closed by default: without scopes, only superusers publish and read. What you open is
decided in the schema and enforced on every read, also on live ones.

## Checklist

Before you go live:

- [ ] `tenantId` and `caller` come from the [verified session](./best-practices.md#security), never from input
- [ ] No request of a user runs with `{ superuser: true }`
- [ ] Projections with data of single users or groups have a [`restrict`](./permissions.md#restricting-rows-by-claims)
- [ ] [Queries](./queries.md) with `unrestricted` or `exposedFields` don't reveal single rows or values
- [ ] Writes check that the caller may change the row, see the [example](#example-users-only-see-their-own-data)
- [ ] Fields which only some may see have [`permissions.fields`](./permissions.md)
- [ ] [Files](./files.md#who-can-see-a-file) are uploaded with `scopes`, `public: true` only for what everyone may see
- [ ] Every [secret](./configuration.md) is another random value of at least 32 characters, e.g. of
      `openssl rand -base64 32`, and only on the server
- [ ] With `auth.jwksUrl`, [`auth.issuer` and `auth.audience`](./react.md#authentication) are set
- [ ] Postgres, Redis and the bucket are not public

## Who checks what

| Sequential checks                                                    | You check                                                      |
| -------------------------------------------------------------------- | -------------------------------------------------------------- |
| signature, expiry and claims of the JWT                              | who gets a JWT, and with which `tenantId`, `scopes` and claims |
| `read` scopes and `restrict` of every read                           | what queries with `unrestricted` or `exposedFields` reveal     |
| `publish` scopes of every event                                      | that the caller may change this row, and that the values are valid |
| that a tenant only reaches its own database and files                | that the user belongs to the tenant                            |
| signed urls, and the scopes of files                                 | which scopes a file gets                                       |
| rows and number of live reads, see [`limits`](./configuration.md)    | rate limits of your own routes and actions                     |

## Example: users only see their own data

The JWT has the id of the user as `sub`:

```ts
import { type Caller, defineEvent, defineProjection, defineQuery, newSequential } from "@caidant/sequential";

const noteWritten = defineEvent({
    name: "NoteWritten",
    payloadFields: { noteId: "ID", ownerId: "ID", text: "String", attachment: "ID|Null" },
    permissions: { publish: ["notes:write"] },
});

const own = [{ claim: "sub", matchesField: "ownerId" }] as const;

const notes = defineProjection([noteWritten], {
    name: "notes",
    dataTableName: "notes",
    fields: { ownerId: "ID", text: "String", attachment: "File|Null" },
    upsert: { NoteWritten: "noteId" },
    permissions: { read: ["notes:read"], restrict: own },
    logic: ({ payloadFields: { ownerId, text, attachment } }) => ({ ownerId, text, attachment }),
});

const noteLengths = defineQuery([notes], {
    name: "noteLengths",
    projections: ["notes"],
    sql: "SELECT id, ownerId, length(text) AS size FROM notes;",
    result: { id: "ID", ownerId: "ID", size: "Int" },
    permissions: { read: ["notes:read"], restrict: own }, // deploying fails without it
});

export const sq = newSequential([noteWritten], [notes], [noteLengths], {
    /* … */
});

/** `session` is the verified one, `noteId` and `text` are input of the user */
export async function editNote(
    session: { tenantId: string; userId: string; caller: Caller },
    noteId: string,
    text: string
) {
    if (text.length > 10_000) {
        throw new Error("the note is too long");
    }

    await sq.command(session.tenantId, session.caller, async ({ getById, publishEvent }) => {
        // `restrict` applies to this read, but not to publishing: null for the note of someone else
        const note = await getById("notes", noteId);
        if (!note) {
            throw new Error("note not found");
        }

        await publishEvent({
            name: "NoteWritten",
            payloadFields: {
                noteId,
                ownerId: session.userId, // never from the input
                text,
                attachment: note.attachment?.id ?? null,
            },
        });
    });
}
```

- create a note with an id which the server generates (`crypto.randomUUID()`). With one from the input,
  a user could overwrite the note of someone else
- the attachment is uploaded with `scopes: ["notes:read"]`. Its url is only part of the reads of the owner, but
  opens for everyone with the scope who gets to know it: files are protected by scopes, not by `restrict`
