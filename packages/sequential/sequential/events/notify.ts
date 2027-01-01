import type { AppliedProjectionChange } from "@/sequential/applyProjections";
import { redisSettings } from "@/sequential/config";
import { publish } from "@/sequential/db/redis";

export type ProjectionChange = AppliedProjectionChange & { tenantId: string };

export const projectionChannel = (tenantId: string) => `sequential:projection:${tenantId}`;

/** informs subscribers about changed rows, only if redis is configured */
export async function notifyProjectionChanges(
    tenantId: string,
    changes: AppliedProjectionChange[]
) {
    if (!redisSettings()) {
        return;
    }

    try {
        for (const change of changes) {
            await publish<ProjectionChange>(projectionChannel(tenantId), { tenantId, ...change });
        }
    } catch (error) {
        // the data is committed already, a failing notification must not fail the publish
        console.error("unable to publish projection changes", error);
    }
}
