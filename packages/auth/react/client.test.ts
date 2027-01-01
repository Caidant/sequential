import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { auth } from "@/test/app/sequential";
import { newAuthReact } from "./hooks";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Reply = { status?: number; body: unknown } | Error | Promise<{ body: unknown }>;

const session = (expiresIn: number, scopes: string[] = ["todos:read"]) => ({
    id: "s1",
    tenantId: "t1",
    scopes,
    expiresIn,
    user: { id: "u1", email: "a@example.com" },
});
const ok = (value: unknown): Reply => ({ body: value });
const failure = (status: number, code: string): Reply => ({
    status,
    body: { error: { code, message: code } },
});

describe("react", () => {
    let calls: string[];
    let bodies: unknown[];
    let replies: Record<string, Reply[]>;
    let browserWindow: EventTarget;
    let browserDocument: EventTarget & { visibilityState: string };
    let stored: Map<string, string>;
    let renderers: ReactTestRenderer[];

    const fakeFetch = (async (url: string, init: RequestInit) => {
        const key = `${init.method} ${url}`;
        calls.push(key);
        if (init.body) {
            bodies.push(JSON.parse(init.body as string));
        }

        const queue = replies[key];
        if (!queue?.length) {
            throw new Error(`unexpected request ${key}`);
        }

        const reply = queue.length > 1 ? queue.shift()! : queue[0]!;
        if (reply instanceof Error) {
            throw reply;
        }

        const { status = 200, body } = (await reply) as { status?: number; body: unknown };
        return Response.json(body, { status });
    }) as typeof fetch;

    const reply = (request: string, ...answers: Reply[]) => {
        const [method, path] = request.split(" ");
        replies[`${method} /api/auth/${path}`] = answers;
    };
    const count = (request: string) => {
        const [method, path] = request.split(" ");
        return calls.filter(call => call === `${method} /api/auth/${path}`).length;
    };

    const setup = () => newAuthReact<typeof auth>({ fetch: fakeFetch });
    const render = async <R>(hook: () => R) => {
        const result: { current: R } = { current: undefined as R };
        const Probe = () => {
            result.current = hook();
            return null;
        };

        let renderer!: ReactTestRenderer;
        await act(async () => {
            renderer = create(createElement(Probe));
        });
        renderers.push(renderer);

        return { result, unmount: () => act(async () => renderer.unmount()) };
    };
    const wait = (seconds: number) =>
        act(async () => {
            await vi.advanceTimersByTimeAsync(seconds * 1000);
        });

    beforeEach(() => {
        vi.useFakeTimers();
        calls = [];
        bodies = [];
        replies = {};
        renderers = [];
        stored = new Map();
        browserWindow = new EventTarget();
        browserDocument = Object.assign(new EventTarget(), { visibilityState: "visible" });
        vi.stubGlobal("window", browserWindow);
        vi.stubGlobal("document", browserDocument);
        vi.stubGlobal("navigator", {});
        vi.stubGlobal("localStorage", {
            setItem: (key: string, value: string) => stored.set(key, value),
        });
    });

    afterEach(async () => {
        await act(async () => {
            renderers.forEach(renderer => renderer.unmount());
        });
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });

    describe("useSession", () => {
        it("loads the session", async () => {
            reply("GET session", ok({ session: session(300) }));
            const { useSession } = setup();

            const { result } = await render(useSession);

            expect(result.current.status).toBe("authenticated");
            expect(result.current.user?.id).toBe("u1");
            expect(result.current.hasScope("todos:read")).toBe(true);
            expect(result.current.hasScope("todos:write")).toBe(false);
            expect(count("POST refresh")).toBe(0);
        });

        it("is unauthenticated for visitors, and does not poll", async () => {
            reply("GET session", ok({ session: null }));
            const { useSession } = setup();

            const { result } = await render(useSession);
            await wait(3600);

            expect(result.current).toMatchObject({ status: "unauthenticated", user: null });
            expect(calls).toHaveLength(1);
        });

        it("asks once for several components", async () => {
            reply("GET session", ok({ session: session(300) }));
            const { useSession } = setup();

            await render(() => [useSession(), useSession()]);
            await render(useSession);

            expect(count("GET session")).toBe(1);
        });

        it("gets an access token right away if there is only a refresh cookie", async () => {
            reply("GET session", ok({ session: session(0) }));
            reply("POST refresh", ok({ session: session(300) }));
            const { useSession } = setup();

            const { result } = await render(useSession);

            expect(count("POST refresh")).toBe(1);
            expect(result.current.session?.expiresIn).toBe(300);
        });

        it("reports that the server cannot be reached, and tries again", async () => {
            reply("GET session", new TypeError("offline"), ok({ session: session(300) }));
            const { useSession } = setup();

            const { result } = await render(useSession);
            expect(result.current).toMatchObject({
                status: "error",
                error: { code: "network_error" },
            });

            await wait(3);
            expect(result.current.status).toBe("authenticated");
        });
    });

    describe("refreshing", () => {
        const loaded = async () => {
            reply("GET session", ok({ session: session(300) }));
            const hooks = setup();
            const rendered = await render(hooks.useSession);
            return { ...hooks, ...rendered };
        };

        it("happens shortly before the token expires, and not earlier", async () => {
            await loaded();
            reply("GET session", ok({ session: session(30) }));
            reply("POST refresh", ok({ session: session(300) }));

            await wait(269);
            expect(count("POST refresh")).toBe(0);

            await wait(2);
            expect(count("POST refresh")).toBe(1);

            await wait(268);
            expect(count("POST refresh")).toBe(1);
            await wait(5);
            expect(count("POST refresh")).toBe(2);
        });

        it("is left out if another tab has done it already", async () => {
            await loaded();
            reply("GET session", ok({ session: session(280) }));

            await wait(272);

            expect(count("GET session")).toBe(2);
            expect(count("POST refresh")).toBe(0);
        });

        it("takes the lock of the browser, which is shared by the tabs", async () => {
            const names: string[] = [];
            vi.stubGlobal("navigator", {
                locks: {
                    request: (name: string, task: () => Promise<void>) => {
                        names.push(name);
                        return task();
                    },
                },
            });

            await loaded();

            expect(names).toEqual(["sequential-auth:/api/auth"]);
        });

        it("logs the user out if the session is over", async () => {
            const { result } = await loaded();
            reply("GET session", ok({ session: null }));

            await wait(272);

            expect(result.current.status).toBe("unauthenticated");
            await wait(3600);
            expect(count("GET session")).toBe(2);
        });

        it("logs the user out if the refresh token is rejected", async () => {
            const { result } = await loaded();
            reply("GET session", ok({ session: session(10) }));
            reply("POST refresh", failure(401, "unauthenticated"));

            await wait(272);

            expect(result.current.status).toBe("unauthenticated");
        });

        it.each([
            ["the network is away", new TypeError("offline") as Reply],
            ["the server fails", failure(500, "internal_error")],
            ["a proxy answers", { status: 502, body: {} } as Reply],
        ])("keeps the session and retries if %s", async (_, answer) => {
            const { result } = await loaded();
            reply("GET session", answer);

            await wait(271);
            expect(result.current.status).toBe("authenticated");
            expect(count("GET session")).toBe(2);

            reply("GET session", ok({ session: session(10) }));
            reply("POST refresh", ok({ session: session(300) }));
            await wait(3);
            expect(count("POST refresh")).toBe(1);
        });

        it("happens when the tab gets focus after a long time", async () => {
            await loaded();
            reply("GET session", ok({ session: session(0) }));
            reply("POST refresh", ok({ session: session(300) }));

            // a sleeping laptop: the time passed, the timers did not run
            vi.setSystemTime(Date.now() + 3600_000);
            await act(async () => {
                browserWindow.dispatchEvent(new Event("focus"));
            });

            expect(count("POST refresh")).toBe(1);
        });

        it("happens when the tab becomes visible, not while it is hidden", async () => {
            await loaded();
            reply("GET session", ok({ session: session(0) }));
            reply("POST refresh", ok({ session: session(300) }));
            vi.setSystemTime(Date.now() + 3600_000);

            browserDocument.visibilityState = "hidden";
            await act(async () => {
                browserDocument.dispatchEvent(new Event("visibilitychange"));
            });
            expect(count("POST refresh")).toBe(0);

            browserDocument.visibilityState = "visible";
            await act(async () => {
                browserDocument.dispatchEvent(new Event("visibilitychange"));
            });
            expect(count("POST refresh")).toBe(1);
        });

        it("does not happen on focus while the token is fresh", async () => {
            await loaded();

            await act(async () => {
                browserWindow.dispatchEvent(new Event("focus"));
            });

            expect(calls).toHaveLength(1);
        });

        it("stops when no component uses the session", async () => {
            const { unmount } = await loaded();

            await unmount();
            await wait(3600);

            expect(calls).toHaveLength(1);
        });

        it("does not bring a session back which was logged out meanwhile", async () => {
            const { result, client } = await loaded();
            let answer!: (value: { body: unknown }) => void;
            reply(
                "GET session",
                new Promise(resolve => {
                    answer = resolve;
                })
            );
            await wait(271);
            expect(count("GET session")).toBe(2);

            reply("POST logout", ok({ status: "ok" }));
            await act(async () => {
                await client.post("logout");
            });
            await act(async () => {
                answer({ body: { session: session(300) } });
            });

            expect(result.current.status).toBe("unauthenticated");
        });
    });

    describe("other tabs", () => {
        const storage = async (key: string) => {
            await act(async () => {
                browserWindow.dispatchEvent(Object.assign(new Event("storage"), { key }));
            });
        };

        it("are told about a login and a logout", async () => {
            reply("GET session", ok({ session: null }));
            const { client, useSession } = setup();
            await render(useSession);

            reply("POST login", ok({ status: "ok", session: session(300) }));
            await act(async () => {
                await client.post("login", { email: "a", password: "b" });
            });
            const afterLogin = stored.get("sequential-auth:/api/auth");
            expect(afterLogin).toBeDefined();

            reply("POST logout", ok({ status: "ok" }));
            await act(async () => {
                await client.post("logout");
            });
            expect(stored.get("sequential-auth:/api/auth")).not.toBe(afterLogin);
        });

        it("make this one load the session again", async () => {
            reply("GET session", ok({ session: session(300) }), ok({ session: null }));
            const { useSession } = setup();
            const { result } = await render(useSession);

            await storage("sequential-auth:/api/auth");

            expect(result.current.status).toBe("unauthenticated");
        });

        it("are not what another key of the storage is about", async () => {
            reply("GET session", ok({ session: session(300) }));
            const { useSession } = setup();
            await render(useSession);

            await storage("theme");

            expect(calls).toHaveLength(1);
        });
    });

    describe("actions", () => {
        const loaded = async () => {
            reply("GET session", ok({ session: null }));
            const hooks = setup();
            const current = await render(hooks.useSession);
            return { hooks, current: current.result };
        };

        it("useLogin sets the session for all components", async () => {
            const { hooks, current } = await loaded();
            const login = await render(hooks.useLogin);
            reply("POST login", ok({ status: "ok", session: session(300) }));

            let output: unknown;
            await act(async () => {
                output = await login.result.current.run({
                    email: "a@example.com",
                    password: "secret",
                });
            });

            expect(output).toMatchObject({ status: "ok" });
            expect(bodies).toEqual([{ email: "a@example.com", password: "secret" }]);
            expect(current.current.status).toBe("authenticated");
        });

        it("useLogin leaves the session alone while a second factor is missing", async () => {
            const { hooks, current } = await loaded();
            const login = await render(hooks.useLogin);
            reply("POST login", ok({ status: "two_factor_required", challenge: "c" }));

            await act(async () => {
                await login.result.current.run({ email: "a", password: "b" });
            });

            expect(current.current.status).toBe("unauthenticated");
        });

        it("has the code of a failure in error, until it is reset", async () => {
            const { hooks } = await loaded();
            const login = await render(hooks.useLogin);
            reply("POST login", {
                status: 429,
                body: { error: { code: "rate_limited", message: "slow down", retryAfter: 42 } },
            });

            let output: unknown = "unset";
            await act(async () => {
                output = await login.result.current.run({ email: "a", password: "b" });
            });

            expect(output).toBeNull();
            expect(login.result.current.error).toMatchObject({
                code: "rate_limited",
                message: "slow down",
                retryAfter: 42,
            });

            await act(async () => login.result.current.reset());
            expect(login.result.current.error).toBeNull();
        });

        it("is pending while the request runs", async () => {
            const { hooks } = await loaded();
            const forgot = await render(hooks.useForgotPassword);
            let answer!: (value: { body: unknown }) => void;
            reply(
                "POST password/forgot",
                new Promise(resolve => {
                    answer = resolve;
                })
            );

            let running!: Promise<unknown>;
            await act(async () => {
                running = forgot.result.current.run({ email: "a" });
            });
            expect(forgot.result.current.pending).toBe(true);

            await act(async () => {
                answer({ body: { status: "ok" } });
                await running;
            });
            expect(forgot.result.current.pending).toBe(false);
        });

        it("renews the token after something changed the session", async () => {
            reply("GET session", ok({ session: session(300) }));
            const hooks = setup();
            const { result } = await render(hooks.useSession);
            const roles = await render(hooks.useSetUserRoles);
            reply("POST users/roles", ok({ user: {} }));
            reply("POST refresh", ok({ session: session(300, ["auth:owner"]) }));

            await act(async () => {
                await roles.result.current.run({ userId: "u1", roles: ["owner"] });
            });

            expect(result.current.hasScope("auth:owner")).toBe(true);
        });

        it.each([
            ["password/change", { currentPassword: "a", password: "b" }, { status: "ok" }],
            ["2fa/enable", { code: "123456" }, { recoveryCodes: [] }],
        ] as const)("%s continues with the session it answers with", async (path, input, body) => {
            reply("GET session", ok({ session: session(300) }));
            const hooks = setup();
            const { result } = await render(hooks.useSession);
            reply(`POST ${path}`, ok({ ...body, session: { ...session(300), id: "s2" } }));

            await act(async () => {
                await hooks.client.post(path, input as never);
            });

            expect(result.current.session?.id).toBe("s2");
            expect(count("POST refresh")).toBe(0);
            expect(stored.has("sequential-auth:/api/auth")).toBe(true);
        });

        it.each([
            ["password/change", { currentPassword: "a", password: "b" }],
            ["2fa/enable", { code: "123456" }],
        ] as const)("%s does not run while a refresh does", async (path, input) => {
            reply("GET session", ok({ session: session(300) }));
            const hooks = setup();
            await render(hooks.useSession);

            let answer!: (value: { body: unknown }) => void;
            reply(
                "GET session",
                new Promise(resolve => {
                    answer = resolve;
                })
            );
            let refreshing!: Promise<void>;
            await act(async () => {
                refreshing = hooks.client.refresh();
            });

            reply(`POST ${path}`, ok({ status: "ok", session: session(300) }));
            let changing!: Promise<unknown>;
            await act(async () => {
                changing = hooks.client.post(path, input as never);
            });
            expect(count(`POST ${path}`)).toBe(0);

            await act(async () => {
                answer({ body: { session: session(300) } });
                await refreshing;
                await changing;
            });
            expect(count(`POST ${path}`)).toBe(1);
        });

        it("an action which needs a session notices that there is none anymore", async () => {
            reply("GET session", ok({ session: session(300) }));
            const hooks = setup();
            const { result } = await render(hooks.useSession);
            const invite = await render(hooks.useInvite);
            reply("POST invites", failure(401, "unauthenticated"));

            await act(async () => {
                await invite.result.current.run({ email: "a", roles: [] });
            });

            expect(result.current.status).toBe("unauthenticated");
        });
    });

    describe("queries", () => {
        it("load and reload", async () => {
            reply(
                "GET providers",
                ok({ providers: [{ id: "google", name: "Google" }] }),
                ok({ providers: [] })
            );
            const { useProviders } = setup();

            const { result } = await render(useProviders);
            expect(result.current).toMatchObject({
                loading: false,
                error: null,
                data: { providers: [{ id: "google", name: "Google" }] },
            });

            await act(async () => {
                await result.current.reload();
            });
            expect(result.current.data).toEqual({ providers: [] });
        });

        it("have the failure in error", async () => {
            reply("GET roles", failure(403, "forbidden"));
            const { useRoles } = setup();

            const { result } = await render(useRoles);

            expect(result.current).toMatchObject({ data: null, error: { code: "forbidden" } });
        });
    });

    it("builds the url to log in with a provider", () => {
        const { ssoUrl } = setup();

        expect(ssoUrl("google")).toBe("/api/auth/sso/google");
        expect(ssoUrl("google", { returnTo: "/a?b=1", invite: "tok" })).toBe(
            "/api/auth/sso/google?returnTo=%2Fa%3Fb%3D1&invite=tok"
        );
    });
});
