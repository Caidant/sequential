import type { ReadRequest } from "@/sequential/readRequest";
import { FAILURE_EVENT, SNAPSHOT_EVENT, subscriptionUrl } from "./protocol";

export interface SubscriptionHandlers {
    /** the result of the read, right after connecting and after every change */
    onSnapshot: (data: unknown) => void;
    /** the subscription is closed and will not recover on its own */
    onFailure: (error: Error) => void;
}

/** the part of the browser's EventSource which is used, so that others can be passed in */
export type EventSourceConstructor = new (url: string) => EventSource;

/**
 * Subscribes to the result of a read. The EventSource reconnects on its own after a lost
 * connection, and the server then starts with a fresh snapshot.
 *
 * @returns the function to unsubscribe
 */
export function openSubscription(
    url: string,
    request: ReadRequest,
    handlers: SubscriptionHandlers,
    EventSourceImpl: EventSourceConstructor = globalThis.EventSource
): () => void {
    const source = new EventSourceImpl(subscriptionUrl(url, request));

    source.addEventListener(SNAPSHOT_EVENT, event => {
        handlers.onSnapshot(JSON.parse((event as MessageEvent<string>).data));
    });

    source.addEventListener(FAILURE_EVENT, event => {
        source.close();
        const { message } = JSON.parse((event as MessageEvent<string>).data) as {
            message: string;
        };
        handlers.onFailure(new Error(message));
    });

    // The EventSource is connecting again after a lost connection. It is closed if the server
    // answered with an error status instead, then there is nothing to wait for.
    source.addEventListener("error", () => {
        if (source.readyState === source.CLOSED) {
            handlers.onFailure(new Error("unable to subscribe, the server rejected the request"));
        }
    });

    return () => source.close();
}
