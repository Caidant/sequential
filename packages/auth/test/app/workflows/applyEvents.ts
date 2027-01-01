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
