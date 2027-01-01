import type { Caller } from "@/schema/types/permission";
import { contextFromJwt, UnauthorizedError } from "@/sequential/auth/jwt";
import { jwtCookie, liveLimits } from "@/sequential/config";
import { RowLimitError } from "@/sequential/data";
import { PermissionError } from "@/sequential/permissions";
import { isQueryRead } from "@/sequential/readRequest";
import type { DeploymentSchema } from "@/sequential/types";
import {
    FAILURE_EVENT,
    parseReadRequest,
    SNAPSHOT_EVENT,
    SUBSCRIPTION_QUERY_PARAM,
} from "./protocol";
import { subscribeToRead } from "./subscribe";

export interface SubscriptionContext {
    tenantId: string;
    caller: Caller;
    /** a subscription is closed at this time, the client has to connect again */
    expiresAt?: Date | undefined;
}

/** keeps the connection from being closed by proxies while nothing changes */
const KEEP_ALIVE_MS = 25_000;

/** the longest delay of a timer, longer ones fire immediately */
const MAX_TIMEOUT_MS = 2_147_483_647;

/** the open streams of this process, by tenant and user */
const openStreams = new Map<string, number>();

/**
 * Counts a stream of the user, unless there are `max` already.
 *
 * @returns the function to call once it has ended, or null
 */
function takeStream(tenantId: string, caller: Caller, max: number): (() => void) | null {
    const user = caller.claims?.sub;

    // others share an unknown identity, they must not lock each other out
    if (typeof user !== "string" || !user) {
        return () => undefined;
    }

    const key = JSON.stringify([tenantId, user]);
    const open = openStreams.get(key) ?? 0;

    if (open >= max) {
        return null;
    }

    openStreams.set(key, open + 1);

    return () => {
        const left = openStreams.get(key)! - 1;
        if (left) {
            openStreams.set(key, left);
        } else {
            openStreams.delete(key);
        }
    };
}

/**
 * Answers a request of the client with a stream of server-sent events. The tenant and the caller
 * come from the JWT of the request, or from the function of the project. Without a valid
 * token (UnauthorizedError) the answer is a 401, other errors of the function are thrown.
 *
 * The stream ends when the token expires. The client connects again then, which authenticates it
 * again.
 */
export async function handleSubscription(
    schema: DeploymentSchema,
    request: Request,
    options: {
        resolveContext?: (request: Request) => SubscriptionContext | Promise<SubscriptionContext>;
    } = {}
): Promise<Response> {
    let subscriptionRequest;
    try {
        subscriptionRequest = parseReadRequest(
            new URL(request.url).searchParams.get(SUBSCRIPTION_QUERY_PARAM)
        );
    } catch (error) {
        return Response.json({ error: (error as Error).message }, { status: 400 });
    }

    let context: SubscriptionContext;
    try {
        context = await (options.resolveContext?.(request) ?? contextFromJwt(request, jwtCookie()));
    } catch (error) {
        if (error instanceof UnauthorizedError) {
            return Response.json({ error: "unauthorized" }, { status: 401 });
        }
        throw error;
    }

    // only now, visitors must not learn which names exist
    if (isQueryRead(subscriptionRequest)) {
        if (!schema.queries?.some(({ name }) => name === subscriptionRequest.queryName)) {
            return Response.json(
                { error: `unknown query '${subscriptionRequest.queryName}'` },
                { status: 400 }
            );
        }
    } else if (
        !schema.projections.some(({ name }) => name === subscriptionRequest.projectionName)
    ) {
        return Response.json(
            { error: `unknown projection '${subscriptionRequest.projectionName}'` },
            { status: 400 }
        );
    }

    const { tenantId, caller, expiresAt } = context;
    const limits = liveLimits();
    const releaseStream = takeStream(tenantId, caller, limits.readsPerUser);

    if (!releaseStream) {
        return Response.json({ error: "too many live reads" }, { status: 429 });
    }

    const encoder = new TextEncoder();
    const abort = new AbortController();
    request.signal.addEventListener("abort", () => abort.abort(), { once: true });
    // the client can have left while its context was resolved, the event does not come again then
    if (request.signal.aborted) {
        abort.abort();
    }

    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            const send = (text: string) => {
                // nothing is read anymore after the client has left
                if (!abort.signal.aborted) {
                    controller.enqueue(encoder.encode(text));
                }
            };
            const keepAlive = setInterval(() => send(": keep-alive\n\n"), KEEP_ALIVE_MS);
            const expiry =
                expiresAt &&
                setTimeout(
                    () => {
                        if (!abort.signal.aborted) {
                            abort.abort();
                            controller.close();
                        }
                    },
                    Math.min(Math.max(expiresAt.getTime() - Date.now(), 0), MAX_TIMEOUT_MS)
                );
            abort.signal.addEventListener("abort", () => clearTimeout(expiry), { once: true });

            void (async () => {
                try {
                    for await (const json of subscribeToRead(
                        schema,
                        tenantId,
                        caller,
                        subscriptionRequest,
                        abort.signal,
                        limits.rows
                    )) {
                        send(`event: ${SNAPSHOT_EVENT}\ndata: ${json}\n\n`);
                    }
                } catch (error) {
                    send(`event: ${FAILURE_EVENT}\ndata: ${JSON.stringify(failure(error))}\n\n`);
                } finally {
                    // only once its last read is done, so that leaving early gets around no limit
                    releaseStream();
                    clearInterval(keepAlive);
                    clearTimeout(expiry);
                    if (!abort.signal.aborted) {
                        controller.close();
                    }
                }
            })();
        },
        cancel() {
            abort.abort();
        },
    });

    return new Response(stream, {
        headers: {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive",
        },
    });
}

function failure(error: unknown) {
    if (error instanceof PermissionError || error instanceof RowLimitError) {
        return { message: error.message };
    }

    // may contain details of the database, which the client must not see
    console.error("subscription failed", error);
    return { message: "the subscription failed" };
}
