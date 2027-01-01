// The browser side of the auth API, without React: requests, and the session with its refreshing.
import { AuthError, type AuthErrorCode } from "@/shared/errors";
import type { AuthApi, AuthEndpoint, AuthTypes, ClientSession } from "@/shared/types";

export interface AuthClientOptions {
    /** where the handlers of the auth server are served, `/api/auth` by default */
    basePath?: string;
    /** seconds before the access token expires at which it is renewed, 30 by default */
    refreshBefore?: number;
    /** `fetch` of the browser by default */
    fetch?: typeof fetch;
}

export type SessionState<T extends AuthTypes = AuthTypes> =
    | { status: "loading"; session: null; error: null }
    /** the server could not be asked */
    | { status: "error"; session: null; error: AuthError }
    | { status: "unauthenticated"; session: null; error: null }
    | { status: "authenticated"; session: ClientSession<T>; error: null };

type Path<Method extends string> = {
    [E in AuthEndpoint]: E extends `${Method} ${infer P}` ? P : never;
}[AuthEndpoint];

export type GetPath = Path<"GET">;
export type PostPath = Path<"POST">;
export type InputOf<T extends AuthTypes, P extends PostPath> = AuthApi<T>[`POST ${P}` &
    AuthEndpoint]["input"];
export type OutputOf<T extends AuthTypes, E extends AuthEndpoint> = AuthApi<T>[E]["output"];

const loading = { status: "loading", session: null, error: null } as const;
const unauthenticated = { status: "unauthenticated", session: null, error: null } as const;

/** they change what the session says: the user, their roles, or whether there is one at all */
const changesSession = new Set<PostPath>([
    "sessions/revoke",
    "password/reset",
    "email/confirm",
    "profile",
    "2fa/disable",
    "users/update",
    "users/roles",
    "users/disable",
    "users/delete",
    "roles/update",
    "roles/delete",
]);

/** they end the current session and answer with a new one */
const replacesSession = new Set<PostPath>(["password/change", "2fa/enable"]);

const RETRY_DELAYS = [2, 5, 15, 30, 60];
// setTimeout fires immediately for anything longer
const MAX_TIMEOUT = 2 ** 31 - 1;

export function newAuthClient<T extends AuthTypes = AuthTypes>(options: AuthClientOptions = {}) {
    const basePath = (options.basePath ?? "/api/auth").replace(/\/+$/, "");
    const refreshBefore = (options.refreshBefore ?? 30) * 1000;
    const storageKey = `sequential-auth:${basePath}`;

    let state: SessionState<T> = loading;
    /** when the access token expires, in ms */
    let expiresAt = 0;
    /** raised whenever the session is set, so that older answers are dropped */
    let version = 0;
    let inFlight: Promise<void> | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let failures = 0;
    let stop: (() => void) | null = null;
    const listeners = new Set<() => void>();

    async function request(method: "GET" | "POST", path: string, body?: unknown) {
        let response: Response;
        try {
            response = await (options.fetch ?? fetch)(`${basePath}/${path}`, {
                method,
                credentials: "same-origin",
                ...(method === "POST"
                    ? {
                          headers: { "content-type": "application/json" },
                          body: JSON.stringify(body ?? {}),
                      }
                    : {}),
            });
        } catch {
            throw new AuthError("network_error", "the server could not be reached");
        }

        let data: unknown;
        try {
            data = await response.json();
        } catch {
            throw new AuthError(
                "network_error",
                `the server answered with status ${response.status} and no JSON`
            );
        }

        if (!response.ok) {
            const error = (
                data as { error?: { code?: AuthErrorCode; message?: string; retryAfter?: number } }
            )?.error;
            if (!error?.code) {
                throw new AuthError(
                    "network_error",
                    `the server answered with status ${response.status}`
                );
            }
            throw new AuthError(error.code, error.message, error.retryAfter);
        }

        return data;
    }

    function schedule() {
        if (timer !== null) {
            clearTimeout(timer);
            timer = null;
        }

        if (!stop || state.status === "unauthenticated" || state.status === "loading") {
            return;
        }

        const delay = failures
            ? RETRY_DELAYS[Math.min(failures, RETRY_DELAYS.length) - 1]! * 1000
            : // never in a loop, also if the token lives shorter than refreshBefore
              Math.max(expiresAt - Date.now() - refreshBefore, 5000);

        timer = setTimeout(() => void refresh(), Math.min(delay, MAX_TIMEOUT));
    }

    function set(session: ClientSession<T> | null) {
        version++;
        failures = 0;
        expiresAt = session ? Date.now() + session.expiresIn * 1000 : 0;
        state = session ? { status: "authenticated", session, error: null } : unauthenticated;
        schedule();
        listeners.forEach(listener => listener());
    }

    function failed(error: AuthError) {
        failures++;
        // a session which is known is kept, it may work again in a moment
        if (state.status !== "authenticated") {
            state = { status: "error", session: null, error };
            listeners.forEach(listener => listener());
        }
        schedule();
    }

    function notifyOtherTabs() {
        try {
            globalThis.localStorage?.setItem(storageKey, `${Date.now()}:${Math.random()}`);
        } catch {
            // no storage, the other tabs notice it later
        }
    }

    /** one refresh at a time over all tabs, where the browser can do that */
    function exclusively(task: () => Promise<void>) {
        const locks = globalThis.navigator?.locks;
        return locks ? locks.request(storageKey, task) : task();
    }

    async function ask(force: boolean) {
        const started = version;

        try {
            let session: ClientSession<T> | null = null;
            if (!force) {
                // another tab may have renewed the token already, the cookie is shared
                session = ((await request("GET", "session")) as OutputOf<T, "GET session">).session;

                if (!session) {
                    if (version === started) {
                        set(null);
                    }
                    return;
                }
            }

            if (!session || session.expiresIn * 1000 <= refreshBefore + 5000) {
                session = ((await request("POST", "refresh")) as OutputOf<T, "POST refresh">)
                    .session;
            }

            if (version === started) {
                set(session);
            }
        } catch (error) {
            if (version !== started) {
                return;
            }

            const authError = error as AuthError;
            if (authError.code === "unauthenticated") {
                set(null);
            } else {
                failed(authError);
            }
        }
    }

    /** loads the session, and renews the access token if it expires soon */
    function refresh() {
        inFlight ??= Promise.resolve(exclusively(() => ask(false))).finally(() => {
            inFlight = null;
        });

        return inFlight;
    }

    /** gets a new access token in any case, as the scopes or the user have changed */
    async function reload() {
        version++;
        await exclusively(() => ask(true));
    }

    function start() {
        const onFocus = () => {
            if (globalThis.document?.visibilityState === "hidden") {
                return;
            }
            // timers of tabs in the background are late, or don't run at all
            if (
                state.status === "error" ||
                (state.status === "authenticated" && expiresAt - Date.now() <= refreshBefore)
            ) {
                void refresh();
            }
        };
        const onStorage = (event: StorageEvent) => {
            // someone logged in or out in another tab
            if (event.key === storageKey) {
                version++;
                void exclusively(() => ask(false));
            }
        };

        const { window, document } = globalThis;
        window?.addEventListener("focus", onFocus);
        window?.addEventListener("online", onFocus);
        window?.addEventListener("storage", onStorage);
        document?.addEventListener("visibilitychange", onFocus);

        return () => {
            window?.removeEventListener("focus", onFocus);
            window?.removeEventListener("online", onFocus);
            window?.removeEventListener("storage", onStorage);
            document?.removeEventListener("visibilitychange", onFocus);
        };
    }

    return {
        /** the current state of the session, the same object until it changes */
        getState: () => state,

        /** the session is loaded and kept fresh as long as anyone is subscribed */
        subscribe(listener: () => void) {
            listeners.add(listener);
            if (!stop) {
                stop = start();
                void refresh();
            }

            return () => {
                listeners.delete(listener);
                if (!listeners.size && stop) {
                    stop();
                    stop = null;
                    schedule();
                }
            };
        },

        refresh,

        async get<P extends GetPath>(path: P) {
            return (await request("GET", path)) as OutputOf<T, `GET ${P}` & AuthEndpoint>;
        },

        async post<P extends PostPath>(
            path: P,
            ...[input]: InputOf<T, P> extends void ? [] : [input: InputOf<T, P>]
        ) {
            let output!: OutputOf<T, `POST ${P}` & AuthEndpoint>;
            try {
                if (replacesSession.has(path)) {
                    // not while a refresh runs, here or in another tab: it would be rejected
                    // with the old token, and its answer would remove the new cookies
                    await inFlight;
                    await exclusively(async () => {
                        output = (await request("POST", path, input)) as typeof output;
                    });
                } else {
                    output = (await request("POST", path, input)) as typeof output;
                }
            } catch (error) {
                if ((error as AuthError).code === "unauthenticated") {
                    set(null);
                }
                throw error;
            }

            const result = output as { session?: ClientSession<T> };
            if (path === "logout" || path === "logout-all") {
                set(null);
                notifyOtherTabs();
            } else if (result.session) {
                set(result.session);
                if (path !== "refresh") {
                    notifyOtherTabs();
                }
            } else if (changesSession.has(path)) {
                // the change is done, a failure to load the session again is not one of it
                await reload();
                notifyOtherTabs();
            }

            return output;
        },

        /** where to send the browser to log in with a provider */
        ssoUrl(provider: string, query: { returnTo?: string; invite?: string } = {}) {
            const params = new URLSearchParams();
            if (query.returnTo) {
                params.set("returnTo", query.returnTo);
            }
            if (query.invite) {
                params.set("invite", query.invite);
            }

            const search = params.toString();
            return `${basePath}/sso/${encodeURIComponent(provider)}${search ? `?${search}` : ""}`;
        },
    };
}

export type AuthClient<T extends AuthTypes = AuthTypes> = ReturnType<typeof newAuthClient<T>>;
