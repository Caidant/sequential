import { archiveEvents } from "@/sequential/archive/archive";
import { isBearerAuthorized } from "@/sequential/auth/bearer";
import { cleanupSecrets, deploySecret } from "@/sequential/config";
import { cleanup, deploy, promote, rollback } from "@/sequential/deploySchema";
import { cleanupFiles } from "@/sequential/files/cleanup";
import type { DeploymentSchema } from "@/sequential/types";

/** the first part of every handler: only whoever knows the secret may change deployments */
function unauthorized(request: Request) {
    if (request.method !== "POST") {
        return Response.json({ error: "method not allowed" }, { status: 405 });
    }

    if (!isBearerAuthorized(request.headers.get("authorization"), deploySecret())) {
        return Response.json({ error: "unauthorized" }, { status: 401 });
    }
}

async function deploymentIdOf(request: Request) {
    const body = (await request.json().catch(() => null)) as { deploymentId?: unknown } | null;

    return typeof body?.deploymentId === "string" ? body.deploymentId : undefined;
}

/**
 * Deploys the schema and starts the workflow which fills the new tables. The webhook for the events
 * is the sibling `event` of the url of the request, so call it by the public url of the deployment.
 */
export async function handleDeploy(
    schema: DeploymentSchema,
    request: Request,
    applyEvents: () => Promise<void>
) {
    const rejected = unauthorized(request);
    if (rejected) {
        return rejected;
    }

    const { origin, pathname } = new URL(request.url);
    const webhookUrl = new URL("event", `${origin}${pathname}`).toString();
    const deploymentId = await deploy(schema, webhookUrl, applyEvents);

    return Response.json({ deploymentId });
}

/** answers 409 until the workflow has filled all tables, so that the caller can try again */
export async function handlePromote(request: Request) {
    return await changeDeployment(request, promote);
}

export async function handleRollback(request: Request) {
    return await changeDeployment(request, rollback);
}

/**
 * Rolls back the expired deployments. Also accepts GET and `CRON_SECRET`, as that is how Vercel Cron
 * calls a route.
 */
export async function handleCleanup(request: Request) {
    return await runScheduled(request, cleanup);
}

/** Moves old events to S3. Called like the cleanup. */
export async function handleArchive(schema: DeploymentSchema, request: Request) {
    return await runScheduled(request, () => archiveEvents(schema.events));
}

/** Deletes files which are not used anymore. Called like the cleanup. */
export async function handleFileCleanup(schema: DeploymentSchema, request: Request) {
    return await runScheduled(request, () => cleanupFiles(schema));
}

async function runScheduled(request: Request, job: () => Promise<{ failed: unknown[] }>) {
    if (request.method !== "GET" && request.method !== "POST") {
        return Response.json({ error: "method not allowed" }, { status: 405 });
    }

    const secrets = cleanupSecrets();

    const header = request.headers.get("authorization");
    if (!secrets.some(secret => isBearerAuthorized(header, secret))) {
        return Response.json({ error: "unauthorized" }, { status: 401 });
    }

    const result = await job();

    // an error status, so that the run shows up as failed
    return Response.json(result, { status: result.failed.length ? 500 : 200 });
}

async function changeDeployment(request: Request, change: (deploymentId: string) => Promise<void>) {
    const rejected = unauthorized(request);
    if (rejected) {
        return rejected;
    }

    const deploymentId = await deploymentIdOf(request);
    if (!deploymentId) {
        return Response.json({ error: "the body needs a deploymentId" }, { status: 400 });
    }

    try {
        await change(deploymentId);
    } catch (error) {
        // the caller is authorized, so the reason helps
        return Response.json({ error: (error as Error).message }, { status: 409 });
    }

    return Response.json({ deploymentId });
}
