// `firstUser`: whoever comes first becomes the owner, and nobody after them
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { oidc, type AuthServerOptions } from "@/index";
import { newAuthReact } from "@/react";
import * as crypto from "@/server/crypto";
import type { auth as definition } from "./app/sequential";
import { CLIENT_SECRET, startFakeProvider, type FakeProvider } from "./fakeProvider";
import {
    auth,
    Browser,
    deploy,
    emails,
    errorCode,
    jwtSecret,
    lastEmail,
    newServer,
    newTenantId,
    password,
    root,
    secret,
    sq,
} from "./helpers";

vi.mock(import("@/server/crypto"), async importOriginal => {
    const original = await importOriginal();
    return { ...original, hashPassword: vi.fn(original.hashPassword) };
});

const background = vi.hoisted(() => ({ promises: [] as Promise<unknown>[] }));
vi.mock(import("@vercel/functions"), async importOriginal => ({
    ...(await importOriginal()),
    waitUntil: (promise: Promise<unknown>) => {
        background.promises.push(promise);
    },
}));

let fake: FakeProvider;
let server: ReturnType<typeof newServer>;

beforeAll(async () => {
    await deploy();
    fake = await startFakeProvider();
    server = newServer({
        firstUser: true,
        providers: [
            oidc({
                clientId: "fake-client",
                clientSecret: CLIENT_SECRET,
                id: "fake",
                name: "Fake",
                issuer: fake.origin,
            }),
        ],
    });
});

afterAll(async () => {
    await fake.close();
});

beforeEach(() => {
    vi.mocked(crypto.hashPassword).mockClear();
});

afterEach(() => {
    emails.length = 0;
    background.promises.length = 0;
});

const input = { email: "first@corp.test", password };

/** a tenant which exists, without users and without invitations */
async function emptyTenant() {
    const id = newTenantId();
    const result = await server.admin.createTenant(id, { email: "placeholder@corp.test" });
    await server.admin.revokeInvite(id, (result as { inviteId: string }).inviteId);
    emails.length = 0;

    return id;
}

const users = (tenantId: string) => sq.getAll(tenantId, root, "authUsers");

async function available(tenantId: string, on = server) {
    const response = await new Browser(tenantId, on).get("first-user");
    expect(response.status).toBe(200);
    return ((await response.json()) as { available: boolean }).available;
}

describe.each([
    ["an existing tenant", emptyTenant],
    ["a tenant which does not exist yet", () => Promise.resolve(newTenantId())],
])("in %s", (_, tenant) => {
    it("the first user can be registered", async () => {
        const tenantId = await tenant();
        expect(await available(tenantId)).toBe(true);
        const browser = new Browser(tenantId, server);

        const result = await browser.ok("first-user", { ...input, name: "Ada" });

        expect(result).toMatchObject({
            status: "ok",
            session: {
                tenantId,
                user: {
                    email: input.email,
                    name: "Ada",
                    roles: ["owner"],
                    emailVerified: false,
                },
            },
        });
        expect((await browser.session())?.scopes).toContain("auth:owner");
        expect(emails).toEqual([]);
        expect(await available(tenantId)).toBe(false);
    });

    it("only one of many at the same time becomes the owner", async () => {
        const tenantId = await tenant();
        const browsers = Array.from({ length: 12 }, () => new Browser(tenantId, server));

        const responses = await Promise.all(
            browsers.map((browser, i) =>
                browser.post("first-user", { email: `racer${i}@corp.test`, password })
            )
        );

        const failed = responses.filter(response => response.status !== 200);
        expect(failed).toHaveLength(11);
        expect(new Set(await Promise.all(failed.map(errorCode)))).toEqual(
            new Set(["first_user_closed"])
        );
        expect(browsers.filter(b => b.cookies.has("sequential-refresh"))).toHaveLength(1);
        expect(await users(tenantId)).toHaveLength(1);
    }, 120_000);
});

describe("without the option", () => {
    const off: [string, AuthServerOptions["firstUser"]][] = [
        ["by default", undefined],
        ["if it is false", false],
        ["if the function says no", () => false],
        ["if the function says so for other tenants", id => id === "someone-else"],
    ];

    describe.each(off)("%s", (_, firstUser) => {
        const closed = () => newServer(firstUser === undefined ? {} : { firstUser });

        it("an empty tenant has no first user", async () => {
            const tenantId = await emptyTenant();

            expect(await available(tenantId, closed())).toBe(false);
            expect(await new Browser(tenantId, closed()).fails("first-user", input)).toBe(
                "first_user_closed"
            );
            expect(await users(tenantId)).toEqual([]);
            expect(crypto.hashPassword).not.toHaveBeenCalled();
        });

        it("no tenant is created", async () => {
            const tenantId = newTenantId();
            const browser = new Browser(tenantId, closed());

            expect((await browser.get("first-user")).status).toBe(404);
            expect(await browser.fails("first-user", input)).toBe("unknown_tenant");
            await expect(
                closed().call("POST first-user", input, { headers: browser.headers() })
            ).rejects.toMatchObject({ code: "unknown_tenant" });
            expect(await sq.tenantExists(tenantId)).toBe(false);
        });
    });

    it("a function which fails is a no", async () => {
        const broken = newServer({
            firstUser: () => {
                throw new Error("down");
            },
        });
        const tenantId = newTenantId();

        expect(await new Browser(tenantId, broken).fails("first-user", input)).toBe(
            "internal_error"
        );
        expect(await sq.tenantExists(tenantId)).toBe(false);
    });
});

describe("a tenant is not created", () => {
    it("by asking whether there can be a first user", async () => {
        const tenantId = newTenantId();

        expect(await available(tenantId)).toBe(true);
        expect(await sq.tenantExists(tenantId)).toBe(false);
    });

    it.each([
        ["without an email", { password }],
        ["with an invalid email", { email: "nope", password }],
        ["without a password", { email: input.email }],
        ["with a weak password", { email: input.email, password: "short" }],
        ["with an invalid name", { ...input, name: 42 }],
        ["with an unknown field", { ...input, fields: { nope: 1 } }],
        ["with a field only admins set", { ...input, fields: { costCenter: "x" } }],
    ])("by a request %s", async (_, body) => {
        const tenantId = newTenantId();

        const response = await new Browser(tenantId, server).post("first-user", body);

        expect(response.status).toBeGreaterThanOrEqual(400);
        expect(response.status).toBeLessThan(500);
        expect(await sq.tenantExists(tenantId)).toBe(false);
    });

    it.each([
        ["from another origin", { origin: "https://evil.test" }],
        ["which is no JSON", { "content-type": "text/plain" }],
    ])("by a request %s", async (_, headers) => {
        const tenantId = newTenantId();

        const response = await new Browser(tenantId, server).post("first-user", input, headers);

        expect([403, 415]).toContain(response.status);
        expect(await sq.tenantExists(tenantId)).toBe(false);
    });

    it("by a request over the rate limit", async () => {
        const limited = newServer({
            firstUser: true,
            rateLimits: { tokenPerIp: { max: 0, windowSeconds: 60 } },
        });
        const tenantId = newTenantId();

        expect(await new Browser(tenantId, limited).fails("first-user", input)).toBe(
            "rate_limited"
        );
        expect(await sq.tenantExists(tenantId)).toBe(false);
        expect(crypto.hashPassword).not.toHaveBeenCalled();
    });

    it.each(["GET session", "POST login", "POST register", "POST password/forgot"] as const)(
        "by %s",
        async endpoint => {
            const tenantId = newTenantId();
            const headers = new Browser(tenantId, server).headers();

            await expect(server.call(endpoint, input as never, { headers })).rejects.toMatchObject({
                code: "unknown_tenant",
            });
            expect(await sq.tenantExists(tenantId)).toBe(false);
        }
    );

    it("for an id which no tenant can have", async () => {
        await expect(
            server.call("POST first-user", input, { headers: new Headers(), tenantId: "a/../b" })
        ).rejects.toMatchObject({ code: "unknown_tenant" });
    });
});

describe("it is closed", () => {
    async function expectClosed(tenantId: string) {
        vi.mocked(crypto.hashPassword).mockClear();
        expect(await available(tenantId)).toBe(false);
        expect(await new Browser(tenantId, server).fails("first-user", input)).toBe(
            "first_user_closed"
        );
        // checked before the expensive part
        expect(crypto.hashPassword).not.toHaveBeenCalled();
    }

    it("after admin.createUser, whatever the role", async () => {
        const tenantId = await emptyTenant();
        await server.admin.createUser(tenantId, { email: "member@corp.test", roles: [] });

        await expectClosed(tenantId);
    });

    it("after admin.createTenant with a password", async () => {
        const tenantId = newTenantId();
        await server.admin.createTenant(tenantId, { email: "owner@corp.test", password });

        await expectClosed(tenantId);
    });

    it("while an owner is invited", async () => {
        const tenantId = newTenantId();
        await server.admin.createTenant(tenantId, { email: "owner@corp.test" });

        await expectClosed(tenantId);
    });

    it("while anyone is invited, and open again once the invitation is revoked", async () => {
        const tenantId = await emptyTenant();
        const { inviteId } = await server.admin.invite(tenantId, {
            email: "guest@corp.test",
            roles: [],
        });
        await expectClosed(tenantId);

        await server.admin.revokeInvite(tenantId, inviteId);

        expect(await available(tenantId)).toBe(true);
    });

    it("after an accepted invitation", async () => {
        const tenantId = await emptyTenant();
        await server.admin.invite(tenantId, { email: "guest@corp.test", roles: [] });
        await new Browser(tenantId, server).ok("invites/accept", {
            token: lastEmail("invite", "guest@corp.test").token,
            password,
        });

        await expectClosed(tenantId);
    });

    it("after a registration", async () => {
        const tenantId = await emptyTenant();
        const browser = new Browser(tenantId, server);
        await browser.ok("register", { email: "self@corp.test" });
        await Promise.all(background.promises);
        expect(await available(tenantId)).toBe(true);

        await browser.ok("register/confirm", {
            token: lastEmail("verifyEmail", "self@corp.test").token,
            password,
        });

        await expectClosed(tenantId);
    });

    it("after a login with a provider", async () => {
        const tenantId = await emptyTenant();
        const browser = new Browser(tenantId, server);
        const start = await browser.get("sso/fake");
        const url = fake.authorize(start.headers.get("location")!, {
            claims: { sub: "sso-user", email: "sso@corp.test", email_verified: true },
        });
        await browser.get(url.href.slice(`${browser.origin}/api/auth/`.length));
        expect(await users(tenantId)).toHaveLength(1);

        await expectClosed(tenantId);
    });

    it("for good, also once every user is deleted and their data is gone", async () => {
        const tenantId = await emptyTenant();
        const user = await server.admin.createUser(tenantId, {
            email: "gone@corp.test",
            roles: [],
        });
        await server.admin.deleteUser(tenantId, user.id);
        expect(await users(tenantId)).toEqual([]);
        expect(await sq.getAll(tenantId, root, "authCredentials")).toEqual([]);

        await expectClosed(tenantId);
    });
});

describe("what happens while the password is hashed", () => {
    /** a server whose commands wait, after everything which is checked before them */
    function gatedServer() {
        let arrived!: () => void;
        let open!: () => void;
        const waiting = new Promise<void>(resolve => (arrived = resolve));
        const gate = new Promise<void>(resolve => (open = resolve));
        const gated = auth.server(
            {
                ...sq,
                command: (async (...args: Parameters<typeof sq.command>) => {
                    arrived();
                    await gate;
                    return await sq.command(...args);
                }) as typeof sq.command,
            },
            {
                secret,
                jwtSecret,
                baseUrl: tenantId => `http://${tenantId}.localhost:3000`,
                redis: { url: process.env.REDIS_URL },
                tenant: request => new URL(request.url).hostname.split(".")[0],
                sendEmail: () => undefined,
                firstUser: true,
            }
        );

        return { gated, waiting, open };
    }

    it.each([
        [
            "a user is created by trusted code",
            (id: string) => server.admin.createUser(id, { email: "faster@corp.test", roles: [] }),
        ],
        [
            "an owner is invited",
            (id: string) => server.admin.invite(id, { email: "boss@corp.test", roles: ["owner"] }),
        ],
        [
            "a registration is confirmed",
            async (id: string) => {
                const browser = new Browser(id, server);
                await browser.ok("register", { email: "quick@corp.test" });
                await Promise.all(background.promises);
                await browser.ok("register/confirm", {
                    token: lastEmail("verifyEmail", "quick@corp.test").token,
                    password,
                });
            },
        ],
        [
            "a user is created and deleted again",
            async (id: string) => {
                const user = await server.admin.createUser(id, {
                    email: "brief@corp.test",
                    roles: [],
                });
                await server.admin.deleteUser(id, user.id);
            },
        ],
    ])("no owner is created if %s", async (_, meanwhile) => {
        const tenantId = await emptyTenant();
        const { gated, waiting, open } = gatedServer();

        const response = new Browser(tenantId, gated).post("first-user", input);
        await waiting;
        await meanwhile(tenantId);
        open();

        expect(await errorCode(await response)).toBe("first_user_closed");
        expect((await users(tenantId)).filter(user => user.roles.includes("owner"))).toEqual([]);
    });
});

describe("with required 2FA", () => {
    it("the first user sets it up before they are logged in", async () => {
        const required = newServer({ firstUser: true, twoFactor: { required: true } });
        const browser = new Browser(newTenantId(), required);

        const result = await browser.ok("first-user", input);

        expect(result).toEqual({
            status: "two_factor_setup_required",
            challenge: expect.any(String),
        });
        expect(browser.cookies.size).toBe(0);
        await browser.ok("2fa/setup", { challenge: result.challenge });
    });
});

describe("with the hooks", () => {
    it("useFirstUser says whether, and useCreateFirstUser logs in", async () => {
        const browser = new Browser(newTenantId(), server);
        const react = newAuthReact<typeof definition>({
            fetch: (async (url: string, init: RequestInit) => {
                const path = url.slice("/api/auth/".length);
                return init.method === "GET"
                    ? await browser.get(path)
                    : await browser.post(path, JSON.parse(init.body as string));
            }) as typeof fetch,
        });

        let hooks!: {
            first: ReturnType<typeof react.useFirstUser>;
            createFirst: ReturnType<typeof react.useCreateFirstUser>;
        };
        const Probe = () => {
            hooks = { first: react.useFirstUser(), createFirst: react.useCreateFirstUser() };
            return null;
        };

        let renderer!: ReturnType<typeof create>;
        act(() => {
            renderer = create(createElement(Probe));
        });

        try {
            await vi.waitFor(() => expect(hooks.first.data).toEqual({ available: true }));

            expect((await hooks.createFirst.run(input))?.status).toBe("ok");
            expect(react.client.getState().status).toBe("authenticated");

            await hooks.first.reload();
            await vi.waitFor(() => expect(hooks.first.data).toEqual({ available: false }));
        } finally {
            act(() => renderer.unmount());
        }
    });
});
