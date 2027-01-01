import type { ApplyEventsCursor } from "@caidant/sequential";

async function applyBatchAfter(cursor?: ApplyEventsCursor) {
    "use step";
    const { sqAfter } = await import("../upgrade");
    return await sqAfter.schema.applyEvents(cursor);
}

export async function applyEventsAfter() {
    "use workflow";
    let cursor = await applyBatchAfter();
    while (cursor) {
        cursor = await applyBatchAfter(cursor);
    }
}
