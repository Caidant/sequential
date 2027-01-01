import type { ReadRequest } from "@/sequential/readRequest";

/** a fresh result of the read, the data is its json */
export const SNAPSHOT_EVENT = "snapshot";
/**
 * The subscription failed and is closed, the data is {"message": string}. Not named "error", as
 * the EventSource uses that one for connection problems, which it retries on its own.
 */
export const FAILURE_EVENT = "failure";

export const SUBSCRIPTION_QUERY_PARAM = "request";

export function subscriptionUrl(baseUrl: string, request: ReadRequest) {
    const separator = baseUrl.includes("?") ? "&" : "?";
    return `${baseUrl}${separator}${SUBSCRIPTION_QUERY_PARAM}=${encodeURIComponent(JSON.stringify(request))}`;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

/** @throws an Error with the reason if the value is not a valid request */
export function parseReadRequest(raw: string | null): ReadRequest {
    let value: unknown;
    try {
        value = JSON.parse(raw ?? "");
    } catch {
        throw new Error(`the query parameter '${SUBSCRIPTION_QUERY_PARAM}' is not valid json`);
    }

    if (!isObject(value)) {
        throw new Error("the request has to be an object");
    }
    if (value.params !== undefined && !isObject(value.params)) {
        throw new Error("params has to be an object");
    }

    if (value.kind === "queryAll" || value.kind === "queryPaginated") {
        if (typeof value.queryName !== "string") {
            throw new Error("queryName has to be a string");
        }
        if (value.pagination !== undefined && !isObject(value.pagination)) {
            throw new Error("pagination has to be an object");
        }
        return value as ReadRequest;
    }

    if (typeof value.projectionName !== "string") {
        throw new Error("projectionName has to be a string");
    }

    if (value.kind === "byId" || value.kind === "events") {
        if (typeof value.id !== "string") {
            throw new Error("id has to be a string");
        }
        return value as ReadRequest;
    }
    if (value.kind === "paginated" || value.kind === "all") {
        return value as ReadRequest;
    }

    throw new Error("kind has to be byId, events, paginated, all, queryAll or queryPaginated");
}
