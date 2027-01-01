import type { Caller } from "@/schema/types/permission";
import { subscribe } from "@/sequential/db/redis";
import { projectionChannel, type ProjectionChange } from "@/sequential/events/notify";
import { executeRead, isQueryRead, type ReadRequest } from "@/sequential/readRequest";
import type { DeploymentSchema } from "@/sequential/types";

/** whether a change can alter the result of the read */
function affects(schema: DeploymentSchema, request: ReadRequest, change: ProjectionChange) {
    if (isQueryRead(request)) {
        const query = schema.queries?.find(({ name }) => name === request.queryName);

        return !query || query.projections.includes(change.projectionName);
    }

    const { include } = (request.params ?? {}) as { include?: string | string[] };

    // an included row can belong to any projection
    if (include !== undefined && include.length > 0) {
        return true;
    }

    return (
        change.projectionName === request.projectionName &&
        (!("id" in request) || change.id === request.id)
    );
}

/**
 * Yields the json of the result of the read, first right away and again after every change which
 * affects it. Reads which would return the same result as the one before are skipped.
 *
 * Changes while a read runs cause another one afterwards, so the last result is always up to
 * date. Ends when the signal is aborted, fails if a read fails.
 */
export async function* subscribeToRead(
    schema: DeploymentSchema,
    tenantId: string,
    caller: Caller,
    request: ReadRequest,
    signal: AbortSignal,
    maxRows?: number
): AsyncGenerator<string> {
    let changed = true;
    let wake: (() => void) | undefined;

    // subscribed before the first read, so that no change in between is missed
    const unsubscribe = await subscribe<ProjectionChange>(projectionChannel(tenantId), change => {
        if (affects(schema, request, change)) {
            changed = true;
            wake?.();
        }
    });

    try {
        let last: string | undefined;

        while (!signal.aborted) {
            if (!changed) {
                await new Promise<void>(resolve => {
                    wake = resolve;
                    signal.addEventListener("abort", () => resolve(), { once: true });
                });
                wake = undefined;
                continue;
            }

            changed = false;
            const json = JSON.stringify(
                await executeRead(schema, tenantId, caller, request, maxRows)
            );

            if (json !== last && !signal.aborted) {
                last = json;
                yield json;
            }
        }
    } finally {
        await unsubscribe();
    }
}
