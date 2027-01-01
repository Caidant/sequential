---
title: Events
description: Define events, their payload types and how they can change.
highlight:
  title: "A full history, by default"
  text: "Every change is stored as a typed event. You know what happened, not only what the data looks like now."
---

```ts
import { defineEvent } from "@caidant/sequential";

export const orderPlaced = defineEvent({
    name: "OrderPlaced",
    payloadFields: {
        orderId: "ID",
        note: "String|Null",
        placedAt: "String", // ISO date
        items: {
            elementType: {
                data: { productId: "ID", quantity: "Int" },
            },
        },
    },
    permissions: { publish: ["orders:write"] },
});
```

| Option          | Meaning                                                                  |
| --------------- | ------------------------------------------------------------------------ |
| `name`          | unique in the schema, at most 255 characters                             |
| `payloadFields` | the typed payload, see below                                             |
| `permissions`   | [`publish` and `read` scopes](./permissions.md). Without, only superusers publish and [read the event in a history](./history.md) |
| `gdpr`          | the fields with [personal data](./gdpr.md)                               |

Pass the event to `newSequential`, and to every [projection](./projections.md) which handles it.

## Field types

| Type          | Definition                                                                  |
| ------------- | --------------------------------------------------------------------------- |
| Scalar        | `"String"`, `"ID"`, `"Int"`, `"Float"`, `"Boolean"`                         |
| Null          | `"String\|Null"`, for objects and arrays `nullable: true`                   |
| Optional      | `"String\|Undefined"`, `"String\|Null\|Undefined"`, or `undefinable: true`  |
| Object        | `{ data: { city: "String" } }`                                              |
| Array         | `{ elementType: "ID" }`                                                     |

There is no date type, use an ISO `"String"`. References and files are `"ID"` in events, their type
is declared by the [projection](./projections.md#field-types).

## Changing an event

Past events stay as they are, so a deploy rejects changes which they would not fit:

| Change                                    | Allowed                     |
| ----------------------------------------- | --------------------------- |
| Add a field which can be `Undefined`      | yes                         |
| Add a required field                      | no                          |
| Allow `Null` or `Undefined` for a field   | yes                         |
| Remove `Null` or `Undefined` from a field | no                          |
| Change the type of a field                | no                          |
| Change `permissions`                      | yes                         |
| Change `gdpr`                             | with [new tables](./gdpr.md) |

These apply to nested fields too. If the meaning of an event changes, define a new event
(`OrderPlacedV2`) and handle both in the projections.
