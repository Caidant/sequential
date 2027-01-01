import { SignJWT } from "jose";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
    authServer,
    Browser,
    emails,
    errorCode,
    jwtSecret,
    lastEmail,
    newServer,
    newTenant,
    newTenantId,
    password,
    root,
    secret,
    sq,
} from "./helpers";

describe("http", () => {
    let tenantId: string;
    let ownerId: string;

    beforeAll(async () => {
        ({ tenantId, ownerId } = await newTenant());
    });

    describe("csrf", () => {
        const login = async (headers: Record<string, string>, without: string[] = []) => {
            const browser = new Browser(tenantId);
            const all = browser.headers({ "content-type": "application/json", ...headers });
            without.forEach(name => all.delete(name));

            return browser.store(
                await authServer.handlers.POST(
                    new Request(`${browser.origin}/api/auth/login`, {
                        method: "POST",
                        headers: all,
                        body: JSON.stringify({ email: "owner@example.com", password }),
                    })
                )
            );
        };

        it.each([
            "https://evil.example",
            "http://localhost:3000",
            "null",
            "http://sub.evil.localhost:3000",
        ])("rejects the origin %s", async origin => {
            const response = await login({ origin });

            expect(response.status).toBe(403);
            expect(await errorCode(response)).toBe("csrf");
            expect(response.headers.getSetCookie()).toEqual([]);
        });

        it("rejects requests without origin and without Sec-Fetch-Site", async () => {
            expect(await errorCode(await login({}, ["origin"]))).toBe("csrf");
        });

        it.each(["cross-site", "same-site"])("rejects Sec-Fetch-Site: %s", async site => {
            expect(await errorCode(await login({ "sec-fetch-site": site }, ["origin"]))).toBe(
                "csrf"
            );
        });

        it("accepts Sec-Fetch-Site: same-origin without an origin", async () => {
            expect((await login({ "sec-fetch-site": "same-origin" }, ["origin"])).status).toBe(200);
        });

        it("accepts configured origins", async () => {
            const server = newServer({ trustedOrigins: ["https://admin.example.com"] });
            const browser = new Browser(tenantId, server);
            const response = await browser.post(
                "login",
                { email: "owner@example.com", password },
                { origin: "https://admin.example.com" }
            );

            expect(response.status).toBe(200);
        });

        it.each([
            "logout",
            "logout-all",
            "refresh",
            "users/delete",
            "2fa/disable",
            "roles",
            "sso/link",
        ])("protects %s", async path => {
            const browser = new Browser(tenantId);
            await browser.login();

            expect(
                await errorCode(await browser.post(path, {}, { origin: "https://evil.example" }))
            ).toBe("csrf");
            expect(await browser.session()).not.toBeNull();
        });
    });

    describe("requests", () => {
        const browser = () => new Browser(tenantId);

        it("have to be json", async () => {
            const b = browser();
            const response = await b.post(
                "login",
                {},
                { "content-type": "application/x-www-form-urlencoded" }
            );

            expect(response.status).toBe(415);
        });

        it.each(["[]", "null", "{", '"text"'])("reject the body %s", async body => {
            const b = browser();
            const response = await authServer.handlers.POST(
                new Request(`${b.origin}/api/auth/login`, {
                    method: "POST",
                    headers: b.headers({ "content-type": "application/json" }),
                    body,
                })
            );

            expect(await errorCode(response)).toBe("invalid_request");
        });

        it("reject large bodies", async () => {
            expect(await browser().fails("login", { padding: "x".repeat(100_000) })).toBe(
                "payload_too_large"
            );
        });

        it("need a known path and method", async () => {
            expect((await browser().get("nope")).status).toBe(404);
            expect((await browser().get("login")).status).toBe(405);
            expect((await browser().post("session")).status).toBe(405);
            expect((await browser().get("constructor")).status).toBe(404);
        });

        it("are served under the basePath", async () => {
            const server = newServer({ basePath: "/auth/" });
            const response = await server.handlers.GET(
                new Request(`http://${tenantId}.localhost:3000/auth/providers`)
            );

            expect(await response.json()).toEqual({ providers: [] });
        });

        it("do not get the details of unexpected errors", async () => {
            const onError = vi.fn();
            const server = newServer({ onError });
            const spy = vi
                .spyOn(sq, "getAll")
                .mockRejectedValueOnce(new Error("connection to 10.0.0.5:5432 refused"));

            try {
                const response = await new Browser(tenantId, server).post("login", {
                    email: "owner@example.com",
                    password,
                });

                expect(response.status).toBe(500);
                expect(await response.json()).toEqual({
                    error: { code: "internal_error", message: "something went wrong" },
                });
                expect(onError).toHaveBeenCalledOnce();
            } finally {
                spy.mockRestore();
            }
        });
    });

    describe("tenants", () => {
        it.each([
            ["POST", "login", { email: "a@example.com", password }],
            ["POST", "register", { email: "a@example.com", password }],
            ["POST", "password/forgot", { email: "a@example.com" }],
            ["POST", "refresh", {}],
            ["POST", "invites/accept", { token: "x", password }],
            ["GET", "session", null],
            ["GET", "sso/anything", null],
        ])(
            "%s %s answers 404 for a tenant which does not exist, and creates none",
            async (method, path, body) => {
                const unknown = newTenantId();
                const browser = new Browser(unknown);
                const response =
                    method === "GET" ? await browser.get(path) : await browser.post(path, body);

                expect(response.status).toBe(404);
                expect(await errorCode(response)).toBe("unknown_tenant");
                expect(await sq.tenantExists(unknown)).toBe(false);
            }
        );

        it("answers 404 if the request has no tenant", async () => {
            const response = await authServer.handlers.GET(
                new Request("http://example.com/api/auth/session")
            );

            expect(await errorCode(response)).toBe("unknown_tenant");
        });
    });

    describe("rate limits", () => {
        const limited = (rateLimits: Parameters<typeof newServer>[0]) =>
            new Browser(tenantId, newServer(rateLimits));
        const wrong = () => ({ email: `${newTenantId()}@example.com`, password: "wrong password" });

        it("stop logins with one address from one IP, also with the right password", async () => {
            const browser = limited({
                rateLimits: { login: { max: 3, windowSeconds: 60 } },
            });
            const body = { email: "owner@example.com", password: "wrong password" };

            for (let attempt = 0; attempt < 3; attempt++) {
                expect(await browser.fails("login", body)).toBe("invalid_credentials");
            }

            const response = await browser.post("login", { ...body, password });
            expect(response.status).toBe(429);
            expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0);
            expect(Number(response.headers.get("retry-after"))).toBeLessThanOrEqual(60);

            browser.ip = "192.0.2.77";
            expect((await browser.post("login", { ...body, password })).status).toBe(200);
        });

        it("start again after a successful login", async () => {
            const browser = limited({ rateLimits: { login: { max: 2, windowSeconds: 60 } } });
            const body = { email: "owner@example.com", password: "wrong password" };

            for (let round = 0; round < 3; round++) {
                expect(await browser.fails("login", body)).toBe("invalid_credentials");
                expect((await browser.post("login", { ...body, password })).status).toBe(200);
            }
        });

        it("stop logins with one address from many IPs", async () => {
            const browser = limited({
                rateLimits: { loginPerEmail: { max: 3, windowSeconds: 60 } },
            });
            const body = wrong();

            for (let attempt = 0; attempt < 3; attempt++) {
                browser.ip = `198.51.100.${attempt}`;
                expect(await browser.fails("login", body)).toBe("invalid_credentials");
            }

            browser.ip = "198.51.100.200";
            expect(await browser.fails("login", body)).toBe("rate_limited");
        });

        it("stop logins with many addresses from one IP", async () => {
            const browser = limited({ rateLimits: { loginPerIp: { max: 3, windowSeconds: 60 } } });

            for (let attempt = 0; attempt < 3; attempt++) {
                expect(await browser.fails("login", wrong())).toBe("invalid_credentials");
            }

            expect(await browser.fails("login", wrong())).toBe("rate_limited");
        });

        it.each([
            ["password/forgot", "resetPassword", "owner@example.com"],
            ["register", "verifyEmail", `${newTenantId()}@example.com`],
            ["register", "accountExists", "owner@example.com"],
        ])(
            "stop emails to one address by %s (%s), without telling the caller",
            async (path, type, email) => {
                const browser = limited({
                    rateLimits: { emailPerAddress: { max: 2, windowSeconds: 1 } },
                });
                await new Promise(resolve => setTimeout(resolve, 1100));
                emails.length = 0;

                for (let attempt = 0; attempt < 5; attempt++) {
                    expect(await browser.ok(path, { email })).toEqual({ status: "ok" });
                }

                expect(emails.map(e => [e.type, e.to])).toEqual([
                    [type, email],
                    [type, email],
                ]);
            }
        );

        it("count the emails of each kind on their own", async () => {
            const browser = limited({
                rateLimits: { emailPerAddress: { max: 1, windowSeconds: 1 } },
            });
            await new Promise(resolve => setTimeout(resolve, 1100));
            emails.length = 0;

            await browser.ok("register", { email: "owner@example.com" });
            await browser.ok("register", { email: "owner@example.com" });
            await browser.ok("password/forgot", { email: "owner@example.com" });

            expect(emails.map(e => e.type)).toEqual(["accountExists", "resetPassword"]);
        });

        it("stop emails which one IP causes", async () => {
            const browser = limited({ rateLimits: { emailPerIp: { max: 2, windowSeconds: 60 } } });
            await browser.ok("password/forgot", { email: "a1@example.com" });
            await browser.ok("password/forgot", { email: "a2@example.com" });

            expect(await browser.fails("password/forgot", { email: "a3@example.com" })).toBe(
                "rate_limited"
            );
        });

        it("stop invitations to one address", async () => {
            const browser = limited({
                rateLimits: { emailPerAddress: { max: 1, windowSeconds: 60 } },
            });
            await browser.login();
            const body = { email: `${newTenantId()}@example.com`, roles: [] };
            await browser.ok("invites", body);

            expect(await browser.fails("invites", body)).toBe("rate_limited");
        });

        it("stop guessing the password of a logged in user", async () => {
            const fresh = await newTenant();
            const browser = new Browser(
                fresh.tenantId,
                newServer({ rateLimits: { verifyPerUser: { max: 3, windowSeconds: 60 } } })
            );
            await browser.login();

            for (let attempt = 0; attempt < 3; attempt++) {
                expect(await browser.fails("2fa/setup", { password: "wrong password" })).toBe(
                    "invalid_credentials"
                );
            }

            expect(await browser.fails("2fa/setup", { password })).toBe("rate_limited");
        });

        it("stop opening links from one IP", async () => {
            const browser = limited({ rateLimits: { tokenPerIp: { max: 2, windowSeconds: 60 } } });
            expect(await browser.fails("register/confirm", { token: "a", password })).toBe(
                "invalid_token"
            );
            expect(await browser.fails("email/confirm", { token: "a" })).toBe("invalid_token");

            expect(await browser.fails("password/reset", { token: "a", password })).toBe(
                "rate_limited"
            );
        });

        it("are separate per tenant", async () => {
            const other = await newTenant();
            const server = newServer({ rateLimits: { loginPerIp: { max: 1, windowSeconds: 60 } } });
            const first = new Browser(tenantId, server);
            const second = new Browser(other.tenantId, server);
            second.ip = first.ip;

            expect(await first.fails("login", wrong())).toBe("invalid_credentials");
            expect(await first.fails("login", wrong())).toBe("rate_limited");
            expect(await second.fails("login", wrong())).toBe("invalid_credentials");
        });
    });

    describe("token confusion", () => {
        const subscribe = (token: string) =>
            sq.handleSubscription(
                new Request(
                    `http://localhost/subscribe?request=${encodeURIComponent(
                        JSON.stringify({ kind: "all", projectionName: "authUsers" })
                    )}`,
                    { headers: { authorization: `Bearer ${token}` } }
                )
            );

        const internalTokens = async () => {
            emails.length = 0;
            const browser = new Browser(tenantId);
            const email = `${newTenantId()}@example.com`;
            await browser.ok("register", { email });
            await browser.ok("password/forgot", { email: "owner@example.com" });
            await authServer.admin.invite(tenantId, { email, roles: ["owner"] });

            const owner = new Browser(tenantId);
            await owner.login();
            await owner.ok("email/change", { email: `new-${email}`, password });

            return {
                register: lastEmail("verifyEmail").token,
                "reset-password": lastEmail("resetPassword").token,
                invite: lastEmail("invite").token,
                "change-email": lastEmail("changeEmail").token,
            };
        };

        it("never takes a token of an email for an access token", async () => {
            for (const [purpose, token] of Object.entries(await internalTokens())) {
                expect((await subscribe(token)).status, purpose).toBe(401);

                const request = new Request(`http://${tenantId}.localhost:3000/`, {
                    headers: { authorization: `Bearer ${token}` },
                });
                expect(await authServer.getSession(request), purpose).toBeNull();
            }
        });

        it("never takes a 2FA challenge for an access token", async () => {
            const { createToken } = await import("@/server/tokens");
            const { token } = await createToken(
                { secret } as never,
                "two-factor",
                tenantId,
                { userId: ownerId, credentialVersion: 1, link: null },
                300
            );

            expect((await subscribe(token)).status).toBe(401);
        });

        it("takes each token only for its own purpose", async () => {
            const tokens = await internalTokens();
            const endpoints = {
                register: "register/confirm",
                "reset-password": "password/reset",
                invite: "invites/accept",
                "change-email": "email/confirm",
            };

            for (const [purpose, token] of Object.entries(tokens)) {
                for (const [other, path] of Object.entries(endpoints)) {
                    if (other !== purpose) {
                        expect(
                            await new Browser(tenantId).fails(path, { token, password }),
                            `${purpose} at ${path}`
                        ).toBe("invalid_token");
                    }
                }

                expect(
                    await new Browser(tenantId).fails("2fa/verify", {
                        challenge: token,
                        code: "123456",
                    }),
                    `${purpose} as challenge`
                ).toBe("invalid_token");
            }
        });

        it("never takes an access token for another token", async () => {
            const browser = new Browser(tenantId);
            await browser.login();
            const token = browser.cookies.get("sequential-token")!;

            for (const path of [
                "register/confirm",
                "password/reset",
                "invites/accept",
                "email/confirm",
            ]) {
                expect(await new Browser(tenantId).fails(path, { token, password }), path).toBe(
                    "invalid_token"
                );
            }
        });

        it("does not accept an access token which is signed with another secret or not at all", async () => {
            const browser = new Browser(tenantId);
            await browser.login();
            const session = (await browser.session())!;
            const claims = { tenantId, sid: session.id, scopes: ["auth:owner"] };

            const forged = await new SignJWT(claims)
                .setProtectedHeader({ alg: "HS256" })
                .setSubject(ownerId)
                .setExpirationTime("5m")
                .sign(new TextEncoder().encode(secret));
            const unsigned = [
                Buffer.from('{"alg":"none"}').toString("base64url"),
                Buffer.from(
                    JSON.stringify({ ...claims, sub: ownerId, exp: Date.now() / 1000 + 300 })
                ).toString("base64url"),
                "",
            ].join(".");

            for (const token of [forged, unsigned]) {
                const request = new Request(`http://${tenantId}.localhost:3000/`, {
                    headers: { authorization: `Bearer ${token}` },
                });
                expect(await authServer.getSession(request)).toBeNull();
            }
        });

        it("does not accept a signed token whose user is not the one of the session", async () => {
            const browser = new Browser(tenantId);
            await browser.login();
            const session = (await browser.session())!;
            const other = await authServer.admin.createUser(tenantId, {
                email: `${newTenantId()}@example.com`,
            });

            const token = await new SignJWT({ tenantId, sid: session.id })
                .setProtectedHeader({ alg: "HS256" })
                .setSubject(other.id)
                .setExpirationTime("5m")
                .sign(new TextEncoder().encode(jwtSecret));

            const request = new Request(`http://${tenantId}.localhost:3000/`, {
                headers: { authorization: `Bearer ${token}` },
            });
            expect(await authServer.getSession(request)).toBeNull();
        });

        it("never puts a superuser claim into an access token", async () => {
            const browser = new Browser(tenantId);
            await browser.login();
            const payload = browser.cookies.get("sequential-token")!.split(".")[1]!;

            expect(Buffer.from(payload, "base64url").toString()).not.toContain("superuser");
            expect(await sq.getAll(tenantId, root, "authSessions")).not.toEqual([]);
        });
    });
});
