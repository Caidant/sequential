---
title: Without Next.js
description: What withSequential generates, written by hand.
highlight: false
---

`withSequential` is only convenience, everything it generates can be written by hand:

- **Workflow**, e.g. `workflows/applyEvents.ts`. It has to be part of the project, as the workflow
  compiler only finds it there, and is the same for every project:

    ```ts
    import type { ApplyEventsCursor } from "@caidant/sequential";

    async function applyBatch(cursor?: ApplyEventsCursor) {
        "use step";
        const { sq } = await import("../sequential");
        return await sq.schema.applyEvents(cursor);
    }

    export async function applyEvents() {
        "use workflow";
        let cursor = await applyBatch();
        while (cursor) {
            cursor = await applyBatch(cursor);
        }
    }
    ```

- **Routes**, each is one line, e.g. `export const POST = (request: Request) => sq.schema.handleEventWebhook(request);`

    | Handler                                                                 | Method         |
    | ----------------------------------------------------------------------- | -------------- |
    | `sq.schema.handleEventWebhook(request)`                                 | POST           |
    | `sq.handleSubscription(request)`                                        | GET            |
    | `sq.schema.handleDeploy(request, applyEvents)`                          | POST           |
    | `sq.schema.handlePromote(request)`, `sq.schema.handleRollback(request)` | POST           |
    | `sq.schema.handleCleanup(request)`, `sq.schema.handleArchive(request)`  | GET            |
    | `sq.schema.handleFileCleanup(request)`                                  | GET            |
    | `sq.handleFiles(request)`, as a catch-all route                         | GET, POST, PUT |
