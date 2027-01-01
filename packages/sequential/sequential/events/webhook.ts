import {
    applyProjections,
    getAffectedEntities,
    type AppliedProjectionChange,
    type EventData,
} from "@/sequential/applyProjections";
import { isBearerAuthorized } from "@/sequential/auth/bearer";
import { webhookSecret } from "@/sequential/config";
import { assertValidTenantId } from "@/sequential/db/name";
import { runInTransaction } from "@/sequential/db/postgres";
import type { DeploymentSchema, StoredDeploymentSchema } from "@/sequential/types";
import { getDoneDataTableNames } from "./done";
import { notifyProjectionChanges } from "./notify";

/** has to be longer than the lock timeout of the receiver, so that it never applies too late */
const REQUEST_TIMEOUT_MS = 10_000;
const LOCK_TIMEOUT = "5s";

interface WebhookPayload {
    tenantId: string;
    event: EventData;
    /** tables which contain the event already, the publisher holds the locks of their rows */
    appliedDataTableNames: string[];
}

export interface Deployment {
    id: string;
    schema: StoredDeploymentSchema;
    promoted: boolean;
    webhookUrl: string | null;
    failed: boolean;
}

/**
 * Sends an event to the deployments which have tables the publisher cannot write to. To be called
 * before the publishing transaction is committed, while the rows are still locked.
 *
 * The promoted deployment has to succeed. Any other one which fails is marked as failed.
 */
export async function sendWebhooks(
    deployments: Deployment[],
    tenantId: string,
    event: EventData,
    publisherDataTableNames: string[]
) {
    const done = await getDoneDataTableNames(tenantId);
    const applied = new Set(publisherDataTableNames.filter(name => done.has(name)));
    const promotedFirst = [...deployments].sort((a, b) => Number(b.promoted) - Number(a.promoted));

    // one after the other, so that no table is written twice at the same time
    for (const deployment of promotedFirst) {
        if (!deployment.webhookUrl || deployment.failed) {
            continue;
        }

        const missing = getAffectedEntities(deployment.schema.projections, event)
            .map(({ projection }) => projection.dataTableName)
            .filter(name => done.has(name) && !applied.has(name));

        if (!missing.length) {
            continue;
        }

        try {
            const response = await send(deployment.webhookUrl, {
                tenantId,
                event,
                appliedDataTableNames: [...applied],
            });

            response.appliedDataTableNames.forEach(name => applied.add(name));
        } catch (error) {
            if (deployment.promoted) {
                throw error;
            }

            console.error(`deployment ${deployment.id} has missed event ${event.serial}`, error);
            await markAsFailed(deployment.id);
        }
    }
}

async function send(url: string, payload: WebhookPayload) {
    const bypass = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
    const response = await fetch(url, {
        method: "POST",
        headers: {
            authorization: `Bearer ${webhookSecret()}`,
            "content-type": "application/json",
            // a deployment protected by Vercel lets the request through with it
            ...(bypass && { "x-vercel-protection-bypass": bypass }),
        },
        // unlike `authorization`, `fetch` would take the secret along to wherever a redirect leads
        redirect: bypass ? "error" : "follow",
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    if (!response.ok) {
        throw new Error(`event webhook ${url} returned status ${response.status}`);
    }

    return (await response.json()) as { appliedDataTableNames: string[] };
}

async function markAsFailed(deploymentId: string) {
    await runInTransaction(
        "sequential",
        async db => {
            await db.query(/* sql */ `UPDATE deployment SET failed = TRUE WHERE id = $1;`, [
                deploymentId,
            ]);
        },
        "lockHolder"
    );
}

export async function handleEventWebhook(schema: DeploymentSchema, request: Request) {
    if (!isAuthorized(request.headers.get("authorization"))) {
        return new Response("unauthorized", { status: 401 });
    }

    const { tenantId, event, appliedDataTableNames } = (await request.json()) as WebhookPayload;
    assertValidTenantId(tenantId);

    return Response.json({
        appliedDataTableNames: await applyWebhookEvent(
            schema,
            tenantId,
            event,
            appliedDataTableNames
        ),
    });
}

/** returns the tables which were written to */
async function applyWebhookEvent(
    schema: DeploymentSchema,
    tenantId: string,
    event: EventData,
    appliedDataTableNames: string[]
) {
    const done = await getDoneDataTableNames(tenantId);
    // tables which are not done get the event from the deployment workflow
    const skip = schema.projections
        .map(projection => projection.dataTableName)
        .filter(name => !done.has(name) || appliedDataTableNames.includes(name));

    if (skip.length === schema.projections.length) {
        return [];
    }

    return await runInTransaction(
        `s_${tenantId}`,
        async (db, context) => {
            // the publisher waits for this request, so waiting for a lock could never end
            await db.query(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}';`);

            const changes: AppliedProjectionChange[] = [];
            await applyProjections(db, schema, event, skip, change => changes.push(change));
            context.runAfterCommit(() => notifyProjectionChanges(tenantId, changes));

            return schema.projections
                .map(projection => projection.dataTableName)
                .filter(name => !skip.includes(name));
        },
        "lockHolder"
    );
}

function isAuthorized(header: string | null) {
    return isBearerAuthorized(header, webhookSecret());
}
