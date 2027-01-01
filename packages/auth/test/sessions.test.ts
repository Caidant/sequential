import { decodeJwt } from "jose";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
    authServer,
    Browser,
    errorCode,
    newServer,
    newTenant,
    newUser,
    password,
    root,
    sq,
} from "./helpers";

describe("sessions", () => {
    let tenantId: string;
    let ownerId: string;

    beforeAll(async () => {
        ({ tenantId, ownerId } = await newTenant());
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    const loggedIn = async () => {
        const browser = new Browser(tenantId);
        await browser.login();
        return browser;
    };
    const later = (seconds: number) => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(Date.now() + seconds * 1000);
    };

    describe("tokens", () => {
        it("issues a short lived access token with the claims sequential reads", async () => {
            const browser = await loggedIn();
            const claims = decodeJwt(browser.cookies.get("sequential-token")!);

            expect(claims).toEqual({
                tenantId,
                sub: ownerId,
                sid: expect.any(String),
                scopes: expect.arrayContaining(["auth:owner", "todos:read"]),
                iat: expect.any(Number),
                exp: claims.iat! + 300,
            });
        });

        it("sets httpOnly, SameSite=Lax cookies, and Secure except on http localhost", async () => {
            const login = (server = authServer, origin = `http://${tenantId}.localhost:3000`) =>
                server.handlers.POST(
                    new Request(`${origin}/api/auth/login`, {
                        method: "POST",
                        headers: { origin, "content-type": "application/json" },
                        body: JSON.stringify({ email: "owner@example.com", password }),
                    })
                );

            const local = (await login()).headers.getSetCookie();
            expect(local.find(c => c.startsWith("sequential-refresh="))).toMatch(
                /; Path=\/; Max-Age=259[12]\d{3}; HttpOnly; SameSite=Lax$/
            );

            const server = newServer({
                baseUrl: "https://app.example.com",
                tenant: () => tenantId,
            });
            const secure = (await login(server, "https://app.example.com")).headers.getSetCookie();
            expect(secure.find(c => c.startsWith("sequential-token="))).toMatch(
                /; Path=\/; Max-Age=300; HttpOnly; Secure; SameSite=Lax$/
            );
        });

        it("stores only a hash of the refresh token", async () => {
            const browser = await loggedIn();
            const [id, random] = browser.cookies.get("sequential-refresh")!.split(".");
            const row = await sq.getById(tenantId, root, "authSessions", id!);

            expect(row?.userId).toBe(ownerId);
            expect(JSON.stringify(row)).not.toContain(random);
        });

        it("is accepted by the routes of sequential with no further setup", async () => {
            const browser = await loggedIn();
            const request = encodeURIComponent(
                JSON.stringify({ kind: "all", projectionName: "authUsers" })
            );
            const abort = new AbortController();
            const response = await sq.handleSubscription(
                new Request(`http://localhost/subscribe?request=${request}`, {
                    headers: browser.headers(),
                    signal: abort.signal,
                })
            );
            abort.abort();

            expect(response.status).toBe(200);
        });
    });

    describe("refresh", () => {
        it("gets a new access token once the old one is expired, without writing anything", async () => {
            const browser = await loggedIn();
            const rows = await sq.getAll(tenantId, root, "authSessions", { metadata: "all" });
            later(400);
            browser.cookies.delete("sequential-token");

            const result = await browser.ok("refresh");

            expect(result.session.expiresIn).toBe(300);
            expect(browser.cookies.has("sequential-token")).toBe(true);
            expect(await sq.getAll(tenantId, root, "authSessions", { metadata: "all" })).toEqual(
                rows
            );
        });

        it("can happen in several tabs at once with the same refresh token", async () => {
            const browser = await loggedIn();
            const responses = await Promise.all([
                browser.post("refresh"),
                browser.post("refresh"),
                browser.post("refresh"),
            ]);

            expect(responses.map(r => r.status)).toEqual([200, 200, 200]);
        });

        it("cannot be done with an access token alone", async () => {
            const browser = await loggedIn();
            browser.cookies.delete("sequential-refresh");

            expect(await browser.fails("refresh")).toBe("unauthenticated");
        });

        it("rejects a refresh token with another secret part and clears the cookies", async () => {
            const browser = await loggedIn();
            const [id] = browser.cookies.get("sequential-refresh")!.split(".");
            browser.cookies.set("sequential-refresh", `${id}.${"a".repeat(43)}`);
            browser.cookies.delete("sequential-token");

            expect(await browser.fails("refresh")).toBe("unauthenticated");
            expect(browser.cookies.size).toBe(0);
        });

        it("ends with the session", async () => {
            const browser = await loggedIn();
            later(31 * 86_400);

            expect(await browser.session()).toBeNull();
            expect(await browser.fails("refresh")).toBe("unauthenticated");
        });

        it("never issues an access token which outlives the session", async () => {
            const server = newServer({ ttl: { session: 120 } });
            const browser = new Browser(tenantId, server);
            const result = await browser.login();

            expect(result.session.expiresIn).toBeLessThanOrEqual(120);
        });

        it("resolves the scopes from the roles again", async () => {
            const { id, browser } = await newUser(tenantId, "promoted@example.com", ["member"]);
            expect((await browser.ok("refresh")).session.scopes).not.toContain("auth:users:invite");

            await authServer.admin.setRoles(tenantId, id, ["admin"]);

            const refreshed = await browser.ok("refresh");
            expect(refreshed.session.scopes).toContain("auth:users:invite");
            expect(decodeJwt(browser.cookies.get("sequential-token")!).scopes).toContain(
                "auth:users:invite"
            );
        });
    });

    describe("getSession", () => {
        it("returns the user, the scopes and a caller for sequential", async () => {
            const { id, browser } = await newUser(tenantId, "caller@example.com");
            const session = await browser.session();

            expect(session).toEqual({
                id: expect.any(String),
                tenantId,
                user: expect.objectContaining({ id, email: "caller@example.com" }),
                scopes: ["auth:users:read", "todos:read", "todos:write"],
                caller: {
                    scopes: ["auth:users:read", "todos:read", "todos:write"],
                    claims: {
                        tenantId,
                        sub: id,
                        sid: session!.id,
                        scopes: ["auth:users:read", "todos:read", "todos:write"],
                    },
                },
            });
            expect(await sq.getAll(session!.tenantId, session!.caller, "todos")).toEqual([]);
        });

        it("works with only the refresh cookie, for server components", async () => {
            const browser = await loggedIn();
            browser.cookies.delete("sequential-token");

            expect((await browser.session())?.user.id).toBe(ownerId);
        });

        it("works with a request and with a bearer token", async () => {
            const browser = await loggedIn();
            const token = browser.cookies.get("sequential-token")!;
            const request = new Request(`http://${tenantId}.localhost:3000/anything`, {
                headers: { authorization: `Bearer ${token}` },
            });

            expect((await authServer.getSession(request))?.user.id).toBe(ownerId);
        });

        it("takes the tenant of the options over the resolver", async () => {
            const browser = await loggedIn();
            const headers = browser.headers();
            headers.set("host", "localhost");

            expect(await authServer.getSession(headers)).toBeNull();
            expect((await authServer.getSession(headers, { tenantId }))?.user.id).toBe(ownerId);
        });

        it("is null without cookies and with garbage", async () => {
            const browser = new Browser(tenantId);
            expect(await browser.session()).toBeNull();

            browser.cookies.set("sequential-token", "garbage");
            browser.cookies.set("sequential-refresh", "%%%");
            expect(await browser.session()).toBeNull();
        });
    });

    describe("revocation", () => {
        it("logout ends the session, also for its access token which is not expired", async () => {
            const browser = await loggedIn();
            const other = await loggedIn();
            const stolen = new Map(browser.cookies);

            await browser.ok("logout");

            expect(browser.cookies.size).toBe(0);
            browser.cookies = stolen;
            expect(await browser.session()).toBeNull();
            expect(await browser.fails("refresh")).toBe("unauthenticated");
            expect(await other.session()).not.toBeNull();
        });

        it("logout without a session just clears the cookies", async () => {
            expect(await new Browser(tenantId).ok("logout")).toEqual({ status: "ok" });
        });

        it("logout everywhere ends all sessions of the user, and none of others", async () => {
            const first = await loggedIn();
            const second = await loggedIn();
            const { browser: other } = await newUser(tenantId, "bystander@example.com");

            await first.ok("logout-all");

            expect(await second.session()).toBeNull();
            expect(await other.session()).not.toBeNull();
        });

        it("lists the own sessions and revokes one of them", async () => {
            const { browser } = await newUser(tenantId, "devices@example.com");
            const phone = new Browser(tenantId);
            phone.userAgent = "Phone";
            await phone.login("devices@example.com");

            const { sessions } = (await (await browser.get("sessions")).json()) as any;
            expect(sessions).toEqual([
                {
                    id: expect.any(String),
                    userAgent: "Phone",
                    createdAt: expect.any(String),
                    expiresAt: expect.any(String),
                    current: false,
                },
                {
                    id: expect.any(String),
                    userAgent: "Test Browser",
                    createdAt: expect.any(String),
                    expiresAt: expect.any(String),
                    current: true,
                },
            ]);

            await browser.ok("sessions/revoke", { sessionId: sessions[0].id });
            expect(await phone.session()).toBeNull();
            expect(await browser.session()).not.toBeNull();
        });

        it("does not revoke the sessions of others", async () => {
            const victim = await loggedIn();
            const { browser } = await newUser(tenantId, "nosy@example.com");
            const sessionId = (await victim.session())!.id;

            expect(await browser.fails("sessions/revoke", { sessionId })).toBe("session_not_found");
            expect(await victim.session()).not.toBeNull();
        });

        it("disabling a user ends their sessions for good", async () => {
            const { id, browser } = await newUser(tenantId, "gone@example.com");

            await authServer.admin.disableUser(tenantId, id);
            expect(await browser.session()).toBeNull();
            expect(
                await new Browser(tenantId).fails("login", { email: "gone@example.com", password })
            ).toBe("invalid_credentials");

            await authServer.admin.enableUser(tenantId, id);
            expect(await browser.session()).toBeNull();
            expect((await new Browser(tenantId).login("gone@example.com")).status).toBe("ok");
        });

        it("deleting a user ends their sessions", async () => {
            const { id, browser } = await newUser(tenantId, "deleted@example.com");

            await authServer.admin.deleteUser(tenantId, id);

            expect(await browser.session()).toBeNull();
            expect(
                await sq.getAll(tenantId, root, "authSessions", { filter: { userId: { eq: id } } })
            ).toEqual([]);
        });

        it("trusted code can end all sessions of a user", async () => {
            const { id, browser } = await newUser(tenantId, "kicked@example.com");

            await authServer.admin.revokeSessions(tenantId, id);
            expect(await browser.session()).toBeNull();
        });

        it("keeps the number of sessions of a user bounded", async () => {
            const { id } = await newUser(tenantId, "many@example.com");

            await sq.command(tenantId, root, async ({ publishEvent }) => {
                for (let index = 0; index < 49; index++) {
                    await publishEvent({
                        name: "AuthSessionCreated",
                        payloadFields: {
                            sessionId: `old-${index}`,
                            userId: id,
                            tokenHash: "x",
                            userAgent: null,
                            createdAt: new Date(Date.now() - 100_000 + index).toISOString(),
                            expiresAt: new Date(
                                Date.now() + (index === 48 ? -1000 : 100_000)
                            ).toISOString(),
                        },
                    });
                }
            });

            await new Browser(tenantId).login("many@example.com");
            await new Browser(tenantId).login("many@example.com");

            const rows = await sq.getAll(tenantId, root, "authSessions", {
                filter: { userId: { eq: id } },
            });
            expect(rows).toHaveLength(50);
            // the expired one and the oldest one made room
            expect(rows.map(row => row.id)).not.toContain("old-48");
            expect(rows.map(row => row.id)).not.toContain("old-0");
        });
    });

    describe("tenants", () => {
        it("never accepts a session of another tenant, even with the same email and password", async () => {
            const other = await newTenant();
            const browser = await loggedIn();

            const foreign = new Browser(other.tenantId);
            foreign.cookies = new Map(browser.cookies);
            expect(await foreign.session()).toBeNull();
            expect(await foreign.fails("refresh")).toBe("unauthenticated");

            foreign.cookies = new Map([
                ["sequential-refresh", browser.cookies.get("sequential-refresh")!],
            ]);
            expect(await foreign.session()).toBeNull();
        });

        it("binds the refresh token to the tenant, also if the session row was copied", async () => {
            const other = await newTenant();
            const browser = await loggedIn();
            const token = browser.cookies.get("sequential-refresh")!;
            const row = (await sq.getById(tenantId, root, "authSessions", token.split(".")[0]!))!;

            await sq.publishEvent(other.tenantId, root, {
                name: "AuthSessionCreated",
                payloadFields: {
                    sessionId: row.id,
                    userId: other.ownerId,
                    tokenHash: row.tokenHash,
                    userAgent: null,
                    createdAt: row.createdAt,
                    expiresAt: row.expiresAt,
                },
            });

            const foreign = new Browser(other.tenantId);
            foreign.cookies.set("sequential-refresh", token);
            expect(await foreign.session()).toBeNull();
        });

        it("has independent accounts for the same email", async () => {
            const other = await newTenant();
            await authServer.admin.setPassword(other.tenantId, other.ownerId, "another password");

            expect(
                await new Browser(other.tenantId).fails("login", {
                    email: "owner@example.com",
                    password,
                })
            ).toBe("invalid_credentials");
            expect((await new Browser(tenantId).login()).status).toBe("ok");
        });
    });

    describe("withFreshSession", () => {
        const run = async (browser: Browser, path = "/dashboard", server = authServer) => {
            let seen: string | null = null;
            const response = await server.withFreshSession(
                new Request(`${browser.origin}${path}`, { headers: browser.headers() }),
                headers => {
                    seen = headers.get("cookie");
                    return new Response("page");
                }
            );

            return { seen: seen as string | null, setCookies: response.headers.getSetCookie() };
        };

        it("does nothing while the access token is fresh", async () => {
            const browser = await loggedIn();

            expect((await run(browser)).setCookies).toEqual([]);
        });

        it("renews an expired access token, for the request and for the browser", async () => {
            const browser = await loggedIn();
            browser.cookies.delete("sequential-token");
            browser.cookies.set("theme", "dark");

            const { seen, setCookies } = await run(browser);

            expect(setCookies).toHaveLength(1);
            const token = /^sequential-token=([^;]+)/.exec(setCookies[0]!)![1]!;
            expect(seen).toContain(`sequential-token=${token}`);
            expect(seen).toContain("theme=dark");
        });

        it("renews a token which is about to expire", async () => {
            const browser = await loggedIn();
            later(285);

            expect((await run(browser)).setCookies).toHaveLength(1);
        });

        it("removes the cookies of a session which is over", async () => {
            const browser = await loggedIn();
            const copy = new Browser(tenantId);
            copy.cookies = new Map(browser.cookies);
            await browser.ok("logout");
            copy.cookies.delete("sequential-token");

            const { seen, setCookies } = await run(copy);

            expect(setCookies.some(c => c.startsWith("sequential-refresh=;"))).toBe(true);
            expect(seen).not.toContain("sequential-refresh");
        });

        it("serves the page if the refresh fails for another reason", async () => {
            const onError = vi.fn();
            const server = newServer({
                onError,
                tenant: () => {
                    throw new Error("the tenant lookup is down");
                },
            });
            const browser = await loggedIn();

            expect((await run(browser, "/dashboard", server)).setCookies).toEqual([]);
            expect(onError).toHaveBeenCalledOnce();
        });

        it("leaves the routes of the auth itself alone", async () => {
            const browser = await loggedIn();
            browser.cookies.delete("sequential-token");

            expect((await run(browser, "/api/auth/session")).setCookies).toEqual([]);
        });
    });

    describe("call", () => {
        it("runs an endpoint as a function and returns the cookies to set", async () => {
            const browser = new Browser(tenantId);
            const { data, cookies } = await authServer.call(
                "POST login",
                { email: "owner@example.com", password },
                { headers: browser.headers() }
            );

            expect(data.status).toBe("ok");
            expect(cookies.map(c => [c.name, c.options.httpOnly])).toEqual([
                ["sequential-token", true],
                ["sequential-refresh", true],
                ["sequential-auth-challenge", true],
            ]);
        });

        it("throws the error of the endpoint", async () => {
            await expect(
                authServer.call(
                    "POST login",
                    { email: "owner@example.com", password: "wrong password" },
                    { headers: new Browser(tenantId).headers() }
                )
            ).rejects.toMatchObject({ code: "invalid_credentials" });
        });

        it("answers GET session with null for visitors", async () => {
            const response = await new Browser(tenantId).get("session");

            expect(await response.json()).toEqual({ session: null });
            expect(response.headers.get("cache-control")).toBe("no-store");
        });

        it("answers endpoints which need a session with 401", async () => {
            const response = await new Browser(tenantId).get("sessions");

            expect(response.status).toBe(401);
            expect(await errorCode(response)).toBe("unauthenticated");
        });
    });
});
