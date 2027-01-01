// regression tests of attacks, and of what keeps them from working
import { Client } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { oidc } from "@/index";
import { totpCode, totpCounter } from "@/server/totp";
import { runInTestDatabase } from "./database";
import { CLIENT_SECRET, startFakeProvider, type FakeProvider } from "./fakeProvider";
import {
    authServer,
    Browser,
    emails,
    lastEmail,
    newServer,
    newTenant,
    newTenantId,
    newUser as newUserOf,
    password,
    root,
    secret,
    sq,
} from "./helpers";

const background = vi.hoisted(() => ({ promises: [] as Promise<unknown>[] }));
vi.mock(import("@vercel/functions"), async importOriginal => ({
    ...(await importOriginal()),
    waitUntil: (promise: Promise<unknown>) => {
        background.promises.push(promise);
    },
}));

let fake: FakeProvider;
let server: ReturnType<typeof newServer>;
let tenantId: string;
let count = 0;

beforeAll(async () => {
    fake = await startFakeProvider();
    server = newServer({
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
    ({ tenantId } = await newTenant());
});

afterAll(async () => {
    await fake.close();
});

afterEach(() => {
    vi.useRealTimers();
    emails.length = 0;
    background.promises.length = 0;
});

const address = () => `person${++count}@corp.test`;
const claimsFor = (email: string) => ({ sub: `sub-${email}`, email, email_verified: true });

async function startSso(browser: Browser, email: string) {
    const response = await browser.get("sso/fake");
    const url = fake.authorize(response.headers.get("location")!, { claims: claimsFor(email) });
    return url.href.slice(`${browser.origin}/api/auth/`.length);
}

async function sso(email: string) {
    const browser = new Browser(tenantId, server);
    const response = await browser.get(await startSso(browser, email));
    return {
        browser,
        location: response.headers.get("location")!,
        session: await browser.session(),
    };
}

async function link(browser: Browser, email: string, input: object = { password }) {
    const { url } = await browser.ok("sso/link", { provider: "fake", ...input });
    return await finishLink(browser, url, email);
}

async function finishLink(browser: Browser, url: string, email: string) {
    const callback = fake.authorize(url, { claims: claimsFor(email) });
    const response = await browser.get(callback.href.slice(`${browser.origin}/api/auth/`.length));
    return new URL(response.headers.get("location")!);
}

const newUser = async () => {
    const email = address();
    return { email, ...(await newUserOf(tenantId, email, ["member"], server)) };
};

/** a code which was not used yet: every one is of a later period */
const code = (totpSecret: string) => {
    if (!vi.isFakeTimers()) {
        vi.useFakeTimers({ toFake: ["Date"] });
    }
    vi.setSystemTime(Date.now() + 30_000);
    return totpCode(totpSecret, totpCounter(Date.now()));
};

const enableTwoFactor = async (browser: Browser) => {
    const setup = await browser.ok("2fa/setup", { password });
    await browser.ok("2fa/enable", { code: code(setup.secret) });
    return setup.secret as string;
};

describe("sessions which are created while the credentials change", () => {
    it("an SSO login concurrent with 2fa/enable is asked for the second factor", async () => {
        const email = address();
        const first = await sso(email);
        const owner = first.browser;
        const second = await sso(email);
        const { secret: totpSecret } = await owner.ok("2fa/setup", {});

        const attacker = new Browser(tenantId, server);
        const callbackPath = await startSso(attacker, email);

        const db = new Client({ connectionString: `${process.env.DATABASE_URL}/postgres` });
        await db.connect();
        const waiting = async () =>
            Number(
                (
                    await db.query(
                        `SELECT count(*) AS n FROM pg_locks l JOIN pg_database d ON d.oid = l.database
                         WHERE lower(d.datname) = lower($1) AND l.locktype = 'advisory' AND NOT l.granted`,
                        [`test_auth_s_${tenantId}`]
                    )
                ).rows[0].n
            );

        let release!: () => void;
        const released = new Promise<void>(resolve => (release = resolve));
        let locked!: () => void;
        const isLocked = new Promise<void>(resolve => (locked = resolve));
        // makes 2fa/enable wait between its event and its commit
        const blocker = sq.command(tenantId, root, async tx => {
            await tx.getById("authSessions", second.session!.id);
            locked();
            await released;
        });

        try {
            await isLocked;
            const enabling = owner.post("2fa/enable", {
                code: totpCode(totpSecret, totpCounter(Date.now())),
            });
            await vi.waitFor(async () => expect(await waiting()).toBe(1), { timeout: 10_000 });
            const callback = attacker.get(callbackPath);
            await vi.waitFor(async () => expect(await waiting()).toBe(2), { timeout: 10_000 });

            release();
            await blocker;
            expect((await enabling).status).toBe(200);

            expect((await callback).headers.get("location")).toContain("/login/two-factor");
            expect(await attacker.session()).toBeNull();
        } finally {
            release();
            await db.end();
        }
    });

    it("a provider is not linked by a flow which was started before the password changed", async () => {
        const { browser } = await newUser();
        const { url } = await browser.ok("sso/link", { provider: "fake", password });
        await browser.ok("password/change", { currentPassword: password, password });

        const location = await finishLink(browser, url, address());

        expect(location.searchParams.get("error")).toBe("unauthenticated");
        expect(await (await browser.get("identities")).json()).toMatchObject({ providers: [] });
    });
});

describe("changing the email address", () => {
    const requested = async () => {
        const user = await newUser();
        const target = address();
        await user.browser.ok("email/change", { email: target, password });
        return { ...user, target, token: lastEmail("changeEmail", target).token };
    };

    it("is not completed by who reads the new address, without a session of the user", async () => {
        const attacker = await requested();
        const victim = new Browser(tenantId, server);

        expect(await victim.fails("email/confirm", { token: attacker.token })).toBe(
            "unauthenticated"
        );
        expect((await authServer.admin.getUser(tenantId, attacker.id))?.email).toBe(attacker.email);

        // so the victim's own login with a provider does not end up in the attacker's account
        expect((await sso(attacker.target)).session?.user.id).not.toBe(attacker.id);
    });

    it("is not completed with the session of another user, who stays logged in", async () => {
        const attacker = await requested();
        const victim = await newUser();

        expect(await victim.browser.fails("email/confirm", { token: attacker.token })).toBe(
            "forbidden"
        );
        expect((await victim.browser.session())?.user.id).toBe(victim.id);
    });

    it("tells the previous address", async () => {
        const user = await requested();
        await user.browser.ok("email/confirm", { token: user.token });

        expect(lastEmail("emailChanged")).toEqual({
            type: "emailChanged",
            tenantId,
            to: user.email,
            name: null,
            newEmail: user.target,
            url: `http://${tenantId}.localhost:3000/login`,
        });
    });

    it("tells nobody if it fails", async () => {
        const user = await requested();
        await authServer.admin.createUser(tenantId, { email: user.target });

        expect(await user.browser.fails("email/confirm", { token: user.token })).toBe(
            "email_taken"
        );
        expect(emails.filter(e => e.type === "emailChanged")).toEqual([]);
    });
});

describe("invitations of an address which got a user another way", () => {
    const invited = async (roles = ["admin"]) => {
        const tenant = (await newTenant()).tenantId;
        const email = address();
        await server.admin.invite(tenant, { email, roles });
        return { tenant, email, token: lastEmail("invite", email).token };
    };
    const openInvites = (tenant: string) =>
        sq.getAll(tenant, root, "authInvites", { metadata: "all" });
    const eventsWith = (tenant: string, value: string) =>
        runInTestDatabase(`s_${tenant}`, `SELECT name FROM event WHERE payload::text LIKE $1`, [
            `%${value}%`,
        ]);

    const register = async (tenant: string, email: string) => {
        const browser = new Browser(tenant, server);
        await browser.ok("register", { email });
        const result = await browser.ok("register/confirm", {
            token: lastEmail("verifyEmail", email).token,
            password,
        });
        return { browser, id: result.session.user.id as string };
    };

    it.each([
        ["registration", (tenant: string, email: string) => register(tenant, email)],
        [
            "admin.createUser",
            (tenant: string, email: string) => server.admin.createUser(tenant, { email }),
        ],
        [
            "an email change",
            async (tenant: string, email: string) => {
                const { browser } = await register(tenant, address());
                await browser.ok("email/change", { email, password });
                await browser.ok("email/confirm", { token: lastEmail("changeEmail", email).token });
            },
        ],
    ])("are closed by %s, and lose the address", async (_, acquire) => {
        const { tenant, email, token } = await invited();

        await acquire(tenant, email);

        expect(await openInvites(tenant)).toEqual([]);
        expect((await eventsWith(tenant, email)).map(event => event.name)).not.toContain(
            "AuthInviteCreated"
        );
        expect(await new Browser(tenant, server).fails("invites/lookup", { token })).toBe(
            "invalid_token"
        );
    });

    it("are no ticket for a second account once the user has another address", async () => {
        const { tenant, email, token } = await invited();
        const { browser } = await register(tenant, email);
        const next = address();
        await browser.ok("email/change", { email: next, password });
        await browser.ok("email/confirm", { token: lastEmail("changeEmail", next).token });

        expect(await new Browser(tenant, server).fails("invites/accept", { token, password })).toBe(
            "invalid_token"
        );
    });

    it("leave nothing behind when the user changes their address and is deleted", async () => {
        const { tenant, email } = await invited(["member"]);
        const { browser, id } = await register(tenant, email);
        const next = address();
        await browser.ok("email/change", { email: next, password });
        await browser.ok("email/confirm", { token: lastEmail("changeEmail", next).token });

        await server.admin.deleteUser(tenant, id);

        expect(await eventsWith(tenant, email)).toEqual([]);
        expect(await eventsWith(tenant, next)).toEqual([]);
    });

    it("are closed by the first owner of a tenant", async () => {
        const tenant = newTenantId();
        const email = address();
        await sq.command(tenant, root, async tx => {
            await tx.publishEvent({
                name: "AuthInviteCreated",
                payloadFields: {
                    inviteId: "00000000-0000-4000-8000-000000000012",
                    email,
                    roles: ["member"],
                    invitedBy: null,
                    createdAt: new Date().toISOString(),
                    expiresAt: new Date(Date.now() + 100_000).toISOString(),
                },
            });
        });

        await server.admin.createTenant(tenant, { email, password });

        expect(await openInvites(tenant)).toEqual([]);
    });
});

describe("a password reset", () => {
    it("unlinks the providers, whoever linked them", async () => {
        const victim = await newUser();
        const attackerAccount = address();
        await link(victim.browser, attackerAccount);
        expect((await sso(attackerAccount)).session?.user.id).toBe(victim.id);

        const recover = new Browser(tenantId, server);
        await recover.ok("password/forgot", { email: victim.email });
        await recover.ok("password/reset", {
            token: lastEmail("resetPassword", victim.email).token,
            password: "victims new password",
        });

        expect((await sso(attackerAccount)).session?.user.id).not.toBe(victim.id);
        expect(
            (await sq.getById(tenantId, root, "authCredentials", victim.id))?.identities
        ).toEqual([]);
    });
});

describe("a change of the credentials", () => {
    const thiefOf = (browser: Browser) => {
        const thief = new Browser(tenantId, server);
        thief.cookies.set("sequential-refresh", browser.cookies.get("sequential-refresh")!);
        return thief;
    };

    it("by the password ends the current refresh token, and answers with a new session", async () => {
        const { id, browser } = await newUser();
        const thief = thiefOf(browser);
        const before = (await browser.session())!.id;

        const result = await browser.ok("password/change", {
            currentPassword: password,
            password: "victims new password",
        });

        expect(await thief.fails("refresh")).toBe("unauthenticated");
        expect(result).toMatchObject({ status: "ok", session: { user: { id } } });
        expect(result.session.id).not.toBe(before);
        // the browser got the cookies of it
        expect((await browser.ok("refresh")).session.id).toBe(result.session.id);
    });

    it("by enabling 2FA ends the current refresh token, and answers with a new session", async () => {
        const { browser } = await newUser();
        const thief = thiefOf(browser);
        const setup = await browser.ok("2fa/setup", { password });

        const result = await browser.ok("2fa/enable", { code: code(setup.secret) });

        expect(await thief.fails("refresh")).toBe("unauthenticated");
        expect(result.recoveryCodes).toHaveLength(10);
        expect(result.session.user.twoFactorEnabled).toBe(true);
        expect((await browser.ok("refresh")).session.id).toBe(result.session.id);
    });
});

describe("an access token without its refresh token", () => {
    const bearerOf = (browser: Browser) => ({
        authorization: `Bearer ${browser.cookies.get("sequential-token")!}`,
    });
    const refused = async (path: string, input: object, headers: Record<string, string>) => {
        const thief = new Browser(tenantId, server);
        const response = await thief.post(path, input, headers);

        expect(response.status, path).toBe(401);
        expect(await response.json()).toMatchObject({ error: { code: "unauthenticated" } });
        expect(thief.cookies.has("sequential-refresh")).toBe(false);
    };

    it("cannot change the password", async () => {
        const victim = await newUser();

        await refused(
            "password/change",
            { currentPassword: password, password: "thief password" },
            bearerOf(victim.browser)
        );
        expect((await new Browser(tenantId, server).login(victim.email)).status).toBe("ok");
    });

    it("cannot enable 2FA", async () => {
        const victim = await newUser();
        const setup = await victim.browser.ok("2fa/setup", { password });

        await refused("2fa/enable", { code: code(setup.secret) }, bearerOf(victim.browser));
        expect((await victim.browser.session())?.user.twoFactorEnabled).toBe(false);
    });

    it("cannot do what a recent login allows to users without a password", async () => {
        const victim = await sso(address());
        const bearer = bearerOf(victim.browser);

        await refused("2fa/setup", {}, bearer);
        await refused("sso/link", { provider: "fake" }, bearer);
        await refused("email/change", { email: address() }, bearer);
    });

    it.each([
        ["2fa/setup", {}],
        ["sso/link", { provider: "fake" }],
        ["email/change", { email: "thief@evil.test" }],
    ])("cannot call %s, also with the password", async (path, input) => {
        const victim = await newUser();

        await refused(path, { ...input, password }, bearerOf(victim.browser));
    });

    it("cannot be combined with the refresh token of another session", async () => {
        const victim = await newUser();
        const thief = await newUser();

        expect(await thief.browser.fails("2fa/setup", { password }, bearerOf(victim.browser))).toBe(
            "unauthenticated"
        );
    });

    it("cannot confirm a new email address", async () => {
        const victim = await newUser();
        const target = address();
        await victim.browser.ok("email/change", { email: target, password });

        await refused(
            "email/confirm",
            { token: lastEmail("changeEmail", target).token },
            bearerOf(victim.browser)
        );
    });

    it("cannot finish linking a provider", async () => {
        const victim = await newUser();
        const { url } = await victim.browser.ok("sso/link", { provider: "fake", password });
        victim.browser.cookies.delete("sequential-refresh");

        const location = await finishLink(victim.browser, url, address());

        expect(location.searchParams.get("error")).toBe("unauthenticated");
        expect(
            (await sq.getById(tenantId, root, "authCredentials", victim.id))?.identities
        ).toEqual([]);
    });

    it("cannot invite, which would end in an account", async () => {
        const email = address();
        const admin = await newUserOf(tenantId, email, ["admin"], server);

        await refused("invites", { email: address(), roles: [] }, bearerOf(admin.browser));
    });
});

describe("changing the password with a second factor", () => {
    const change = { currentPassword: password, password: "a new password" };

    it("needs a code", async () => {
        const user = await newUser();
        const totpSecret = await enableTwoFactor(user.browser);

        expect(await user.browser.fails("password/change", change)).toBe(
            "reauthentication_required"
        );
        expect(await user.browser.fails("password/change", { ...change, code: "000000x" })).toBe(
            "invalid_code"
        );
        const result = await user.browser.ok("password/change", {
            ...change,
            code: code(totpSecret),
        });

        expect(result.status).toBe("ok");
        expect((await user.browser.ok("refresh")).session.id).toBe(result.session.id);
    });
});

describe("a second factor challenge", () => {
    const challenged = async () => {
        const user = await newUser();
        const totpSecret = await enableTwoFactor(user.browser);
        const other = new Browser(tenantId, server);
        const { challenge } = await other.login(user.email);
        const verify = () => other.post("2fa/verify", { challenge, code: code(totpSecret) });

        return { ...user, totpSecret, verify };
    };

    it("works while nothing changed", async () => {
        expect((await (await challenged()).verify()).status).toBe(200);
    });

    it("is void after logging out everywhere", async () => {
        const { browser, verify } = await challenged();
        await browser.ok("logout-all");

        expect((await verify()).status).toBe(400);
    });

    it("is void after trusted code revoked the sessions", async () => {
        const { id, verify } = await challenged();
        await server.admin.revokeSessions(tenantId, id);

        expect((await verify()).status).toBe(400);
    });

    it("is void after a provider was unlinked", async () => {
        const user = await newUser();
        await link(user.browser, address());
        const totpSecret = await enableTwoFactor(user.browser);
        const other = new Browser(tenantId, server);
        const { challenge } = await other.login(user.email);

        await user.browser.ok("sso/unlink", { provider: "fake", code: code(totpSecret) });

        expect(await other.fails("2fa/verify", { challenge, code: code(totpSecret) })).toBe(
            "invalid_token"
        );
    });

    it("is void after a password reset", async () => {
        const { email, verify } = await challenged();
        const recover = new Browser(tenantId, server);
        await recover.ok("password/forgot", { email });
        await recover.ok("password/reset", {
            token: lastEmail("resetPassword", email).token,
            password: "victims new password",
        });

        expect((await verify()).status).toBe(400);
    });
});

describe("with a second factor, the password alone", () => {
    const endpoints: [string, object][] = [
        ["2fa/disable", {}],
        ["2fa/recovery-codes", {}],
        ["email/change", { email: "elsewhere@corp.test" }],
        ["sso/link", { provider: "fake" }],
        ["sso/unlink", { provider: "fake" }],
    ];

    it.each(endpoints)("does not allow %s", async (path, input) => {
        const user = await newUser();
        await link(user.browser, address());
        const totpSecret = await enableTwoFactor(user.browser);

        expect(await user.browser.fails(path, { ...input, password })).toBe(
            "reauthentication_required"
        );
        expect(await user.browser.fails(path, input)).toBe("reauthentication_required");
        await user.browser.ok(path, { ...input, code: code(totpSecret) });
    });
});

describe("rate limits of logins", () => {
    it("one client cannot lock a user out from everywhere", async () => {
        const limited = newServer({
            rateLimits: {
                login: { max: 3, windowSeconds: 60 },
                loginPerEmail: { max: 6, windowSeconds: 60 },
            },
        });
        const { email } = await newUser();
        const attacker = new Browser(tenantId, limited);
        const codes: string[] = [];
        for (let attempt = 0; attempt < 10; attempt++) {
            codes.push(await attacker.fails("login", { email, password: "wrong password" }));
        }
        expect(codes.filter(c => c === "invalid_credentials")).toHaveLength(3);

        expect((await new Browser(tenantId, limited).login(email)).status).toBe("ok");
    });
});

describe("the IP of a request", () => {
    const attempts = async (
        options: Parameters<typeof newServer>[0],
        forwarded: (attempt: number) => string
    ) => {
        const limited = newServer({
            rateLimits: { loginPerIp: { max: 2, windowSeconds: 60 } },
            ...options,
        });
        const codes: string[] = [];
        for (let attempt = 0; attempt < 4; attempt++) {
            const browser = new Browser(tenantId, limited);
            browser.ip = forwarded(attempt);
            codes.push(await browser.fails("login", { email: address(), password: "wrong" }));
        }

        return codes.filter(c => c === "rate_limited").length;
    };
    const unique = () => `ip-${newTenantId()}`;

    it("is the last entry of x-forwarded-for, whatever the client put in front of it", async () => {
        const real = unique();

        expect(await attempts({}, attempt => `192.0.2.${attempt}, ${real}`)).toBe(2);
    });

    it("differs for different last entries", async () => {
        expect(await attempts({}, () => `192.0.2.1, ${unique()}`)).toBe(0);
    });

    it("is further left behind several proxies", async () => {
        const real = unique();

        expect(
            await attempts(
                { trustedProxies: 2 },
                attempt => `spoof-${attempt}, ${real}, ${unique()}`
            )
        ).toBe(2);
    });

    describe.each([
        ["trustedProxies is 0", { trustedProxies: 0 }],
        ["clientIp knows none", { clientIp: () => null }],
    ])("if %s", (_, unknown) => {
        const options = {
            ...unknown,
            rateLimits: {
                login: { max: 3, windowSeconds: 60 },
                loginPerIp: { max: 2, windowSeconds: 60 },
                emailPerIp: { max: 2, windowSeconds: 60 },
                tokenPerIp: { max: 2, windowSeconds: 60 },
            },
        };

        it("one client does not lock out the others", async () => {
            const limited = newServer(options);
            const client = new Browser(tenantId, limited);

            for (let attempt = 0; attempt < 6; attempt++) {
                expect(await client.fails("login", { email: address(), password: "wrong" })).toBe(
                    "invalid_credentials"
                );
                await client.ok("password/forgot", { email: address() });
                expect(await client.fails("email/confirm", { token: "x" })).toBe("invalid_token");
            }
        });

        it("logins are still limited per address", async () => {
            const limited = newServer(options);
            const { email } = await newUser();
            const client = new Browser(tenantId, limited);
            const codes: string[] = [];
            for (let attempt = 0; attempt < 5; attempt++) {
                codes.push(await client.fails("login", { email, password: "wrong password" }));
            }

            expect(codes).toEqual([
                "invalid_credentials",
                "invalid_credentials",
                "invalid_credentials",
                "rate_limited",
                "rate_limited",
            ]);
        });
    });

    it("comes from clientIp if the app has one", async () => {
        const real = unique();

        expect(await attempts({ clientIp: () => real }, () => unique())).toBe(2);
    });
});

describe("emails", () => {
    it.each(["password/forgot", "register"])(
        "%s does not wait for the email to be sent, and hands it to waitUntil",
        async path => {
            const { email } = await newUser();
            let finish!: () => void;
            const sending = new Promise<void>(resolve => (finish = resolve));
            let called = false;
            const slow = newServer({
                sendEmail: () => {
                    called = true;
                    return sending;
                },
            });
            background.promises.length = 0;

            // would time out if the response waited for the email
            expect(await new Browser(tenantId, slow).ok(path, { email })).toEqual({ status: "ok" });
            expect(called).toBe(true);
            expect(background.promises).toHaveLength(1);

            finish();
            await background.promises[0];
        },
        5000
    );

    it("a failure in the background is reported", async () => {
        const { email } = await newUser();
        const onError = vi.fn();
        const failing = newServer({
            onError,
            sendEmail: () => Promise.reject(new Error("smtp is down")),
        });
        background.promises.length = 0;

        await new Browser(tenantId, failing).ok("password/forgot", { email });
        await Promise.all(background.promises);

        expect(onError).toHaveBeenCalledOnce();
    });

    it("anonymous requests for an address don't make the reset of its owner fail", async () => {
        const { email } = await newUser();
        const attacker = new Browser(tenantId, server);
        for (let attempt = 0; attempt < 8; attempt++) {
            await attacker.ok("password/forgot", { email });
            await attacker.ok("register", { email });
        }

        expect(await new Browser(tenantId, server).ok("password/forgot", { email })).toEqual({
            status: "ok",
        });
    });
});

describe("options and responses", () => {
    it("jwtSecret has to be long enough", async () => {
        const weak = newServer({ jwtSecret: "short" });

        await expect(weak.admin.getUser(tenantId, "x")).rejects.toThrow(
            "`jwtSecret` of auth.server has to be at least 32 characters"
        );
    });

    it.each([-1, 1.5])("trustedProxies cannot be %s", async trustedProxies => {
        await expect(newServer({ trustedProxies }).admin.getUser(tenantId, "x")).rejects.toThrow(
            "trustedProxies"
        );
    });

    it("a response which gets cookies from withFreshSession is not cacheable", async () => {
        expect(secret).toBeDefined();
        const { browser } = await newUser();
        const run = () =>
            server.withFreshSession(
                new Request(`${browser.origin}/dashboard`, { headers: browser.headers() }),
                () => new Response("page", { headers: { "Cache-Control": "public, max-age=600" } })
            );

        expect((await run()).headers.get("cache-control")).toBe("public, max-age=600");

        browser.cookies.delete("sequential-token");
        const renewed = await run();
        expect(renewed.headers.getSetCookie()).toHaveLength(1);
        expect(renewed.headers.get("cache-control")).toBe("private, no-store");
    });
});
