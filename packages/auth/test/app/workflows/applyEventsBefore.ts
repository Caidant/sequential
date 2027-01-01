import type { ApplyEventsCursor } from "@caidant/sequential";

async function applyBatchBefore(cursor?: ApplyEventsCursor) {
    "use step";
    const { sqBefore } = await import("../upgrade");
    return await sqBefore.schema.applyEvents(cursor);
}

export async function applyEventsBefore() {
    "use workflow";
    let cursor = await applyBatchBefore();
    while (cursor) {
        cursor = await applyBatchBefore(cursor);
    }
}
