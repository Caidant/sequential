// this file is all a using project needs besides its schema
import type { ApplyEventsCursor } from "@/index";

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
