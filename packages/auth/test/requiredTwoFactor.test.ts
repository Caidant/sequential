// `twoFactor.required`: nobody for whom it is required is logged in without a second factor
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { oidc, type AuthServerOptions } from "@/index";
import { newAuthReact } from "@/react";
import { totpCode, totpCounter } from "@/server/totp";
import { type auth } from "./app/sequential";
import { CLIENT_SECRET, startFakeProvider, type FakeProvider } from "./fakeProvider";
import {
    authServer,
    Browser,
    emails,
    lastEmail,
    newServer,
    newTenant,
    password,
    root,
    sq,
} from "./helpers";

const background = vi.hoisted(() => ({ promises: [] as Promise<unknown>[] }));
vi.mock(import("@vercel/functions"), async importOriginal => ({
    ...(await importOriginal()),
    waitUntil: (promise: Promise<unknown>) => {
        background.promises.push(promise);
    },
}));

type Types = NonNullable<typeof auth.$types>;
type Required = NonNullable<NonNullable<AuthServerOptions<Types>["twoFactor"]>["required"]>;

let fake: FakeProvider;
let server: ReturnType<typeof newServer>;
let tenantId: string;
let ownerId: string;
let count = 0;
/** what the server of these tests answers, changed by the tests */
let required: Required = true;

const options = () => ({
    providers: [
        oidc({
            clientId: "fake-client",
            clientSecret: CLIENT_SECRET,
            id: "fake",
            name: "Fake",
            issuer: fake.origin,
        }),
    ],
    twoFactor: {
        required: (context: Parameters<Exclude<Required, boolean>>[0]) =>
            typeof required === "function" ? required(context) : required,
    },
});

beforeAll(async () => {
    fake = await startFakeProvider();
    server = newServer(options());
    ({ tenantId, ownerId } = await newTenant());
});

afterAll(async () => {
    await fake.close();
});

beforeEach(() => {
    required = true;
});

afterEach(() => {
    vi.useRealTimers();
    emails.length = 0;
    background.promises.length = 0;
});

const address = () => `required${++count}@corp.test`;
const browser = () => new Browser(tenantId, server);

/** a code which was not used yet: every one is of a later period */
const code = (totpSecret: string) => {
    if (!vi.isFakeTimers()) {
        vi.useFakeTimers({ toFake: ["Date"] });
    }
    vi.setSystemTime(Date.now() + 30_000);
    return totpCode(totpSecret, totpCounter(Date.now()));
};

async function newPerson(roles = ["member"]) {
    const email = address();
    const user = await server.admin.createUser(tenantId, {
        email,
        password,
        roles,
        emailVerified: true,
    });

    return { id: user.id, email };
}

const sessionsOf = (userId: string) =>
    sq.getAll(tenantId, root, "authSessions", { filter: { userId: { eq: userId } } });

async function challengeOf(email: string) {
    const result = await browser().login(email);
    expect(result).toEqual({ status: "two_factor_setup_required", challenge: expect.any(String) });
    return result.challenge as string;
}

async function enroll(client: Browser, input: { challenge?: string }) {
    const setup = await client.ok("2fa/setup", input);
    const result = await client.ok("2fa/enable", { ...input, code: code(setup.secret) });
    return { secret: setup.secret as string, ...result };
}

/** a user who is logged in since before 2FA was required */
async function loggedInBefore(roles = ["member"]) {
    const person = await newPerson(roles);
    const before = required;
    required = false;
    const client = browser();
    expect((await client.login(person.email)).status).toBe("ok");
    required = before;

    return { ...person, client };
}

describe("a login of a user who has to set up 2FA", () => {
    it("gets no session, no access token and no refresh token", async () => {
        const person = await newPerson();
        const client = browser();

        const response = await client.post("login", { email: person.email, password });

        expect(response.status).toBe(200);
        expect(response.headers.getSetCookie()).toEqual([]);
        expect(await response.json()).toEqual({
            status: "two_factor_setup_required",
            challenge: expect.any(String),
        });
        expect(await client.session()).toBeNull();
        expect(await sessionsOf(person.id)).toEqual([]);
    });

    it("is completed by setting it up, which returns the recovery codes and the session", async () => {
        const person = await newPerson();
        const client = browser();
        const challenge = await challengeOf(person.email);

        const result = await enroll(client, { challenge });

        expect(result.recoveryCodes).toHaveLength(10);
        expect(result.session.user).toMatchObject({ id: person.id, twoFactorEnabled: true });
        expect((await client.session())?.user.id).toBe(person.id);
        expect(client.cookies.has("sequential-refresh")).toBe(true);
        expect((await browser().login(person.email)).status).toBe("two_factor_required");
    });

    it("is answered like any other with a wrong password", async () => {
        const person = await newPerson();

        expect(await browser().fails("login", { email: person.email, password: "wrong" })).toBe(
            "invalid_credentials"
        );
    });

    it("of the owner of a new tenant", async () => {
        const id = `t${Date.now()}req`;
        await server.admin.createTenant(id, { email: "boss@corp.test", password });

        expect((await new Browser(id, server).login("boss@corp.test")).status).toBe(
            "two_factor_setup_required"
        );
    });

    it("after a registration", async () => {
        const email = address();
        const client = browser();
        await client.ok("register", { email });
        await Promise.all(background.promises);

        const response = await client.post("register/confirm", {
            token: lastEmail("verifyEmail", email).token,
            password,
        });
        const result = (await response.json()) as { status: string; challenge: string };

        expect(result.status).toBe("two_factor_setup_required");
        expect(response.headers.getSetCookie()).toEqual([]);
        const user = await server.admin.getUserByEmail(tenantId, email);
        expect(await sessionsOf(user!.id)).toEqual([]);
        expect((await enroll(client, { challenge: result.challenge })).session.user.email).toBe(
            email
        );
    });

    it("after accepting an invitation", async () => {
        const email = address();
        await server.admin.invite(tenantId, { email, roles: ["member"] });
        const client = browser();

        const result = await client.ok("invites/accept", {
            token: lastEmail("invite", email).token,
            password,
        });

        expect(result.status).toBe("two_factor_setup_required");
        expect(client.cookies.size).toBe(0);
        expect((await enroll(client, { challenge: result.challenge })).session.user.email).toBe(
            email
        );
    });

    it("of exactly the users the function says, which gets their tenant, user and scopes", async () => {
        const seen: unknown[] = [];
        required = context => {
            seen.push(context);
            return context.scopes.includes("auth:users:update");
        };
        const member = await newPerson();
        const support = await newPerson(["support"]);

        expect((await browser().login(member.email)).status).toBe("ok");
        expect((await browser().login(support.email)).status).toBe("two_factor_setup_required");
        expect(seen).toContainEqual({
            tenantId,
            user: expect.objectContaining({ id: support.id, roles: ["support"] }),
            scopes: ["auth:users:read", "auth:users:update", "todos:read"],
        });
    });

    it("fails closed if the function fails", async () => {
        const person = await newPerson();
        required = () => {
            throw new Error("policy service is down");
        };
        const client = browser();

        expect(await client.fails("login", { email: person.email, password })).toBe(
            "internal_error"
        );
        expect(client.cookies.size).toBe(0);
        expect(await sessionsOf(person.id)).toEqual([]);
    });
});

describe("a login with a provider of a user who has to set up 2FA", () => {
    const claimsFor = (email: string) => ({ sub: `sub-${email}`, email, email_verified: true });

    async function sso(email: string, query = "", client = browser()) {
        const start = await client.get(`sso/fake${query}`);
        const url = fake.authorize(start.headers.get("location")!, { claims: claimsFor(email) });
        const response = await client.get(url.href.slice(`${client.origin}/api/auth/`.length));

        return { client, location: new URL(response.headers.get("location")!) };
    }

    async function expectSetup(result: Awaited<ReturnType<typeof sso>>) {
        expect(result.location.pathname).toBe("/login/two-factor-setup");
        expect(result.location.searchParams.get("returnTo")).toBe("/");
        expect(result.client.cookies.has("sequential-token")).toBe(false);
        expect(result.client.cookies.has("sequential-refresh")).toBe(false);
        expect(await result.client.session()).toBeNull();
    }

    it("goes to the setup page, where the challenge is in a cookie", async () => {
        const email = address();
        const result = await sso(email);

        await expectSetup(result);
        expect((await enroll(result.client, {})).session.user.email).toBe(email);
        expect(result.client.cookies.has("sequential-auth-challenge")).toBe(false);

        expect((await sso(email)).location.pathname).toBe("/login/two-factor");
    });

    it("if the provider was linked before it was required", async () => {
        const email = address();
        required = false;
        expect((await sso(email)).location.pathname).toBe("/");
        required = true;

        await expectSetup(await sso(email));
    });

    it("if it accepts an invitation", async () => {
        const email = address();
        await server.admin.invite(tenantId, { email, roles: ["member"] });
        const token = lastEmail("invite", email).token;

        await expectSetup(await sso(email, `?invite=${encodeURIComponent(token)}`));
    });

    it("links the provider to an existing user only once 2FA is set up", async () => {
        const person = await newPerson();
        const result = await sso(person.email);
        const identities = async () =>
            (await sq.getById(tenantId, root, "authCredentials", person.id))!.identities;

        await expectSetup(result);
        expect(await identities()).toEqual([]);

        await enroll(result.client, {});
        expect(await identities()).toHaveLength(1);
    });

    it("ends what the browser was logged in as before", async () => {
        required = false;
        const client = browser();
        await sso(address(), "", client);
        expect(await client.session()).not.toBeNull();
        required = true;

        await expectSetup(await sso(address(), "", client));
    });
});

describe("the setup challenge", () => {
    it("is useless once 2FA is on", async () => {
        const person = await newPerson();
        const challenge = await challengeOf(person.email);
        const other = await challengeOf(person.email);
        const result = await enroll(browser(), { challenge });

        for (const token of [challenge, other]) {
            expect(await browser().fails("2fa/setup", { challenge: token })).toBe("invalid_token");
            expect(
                await browser().fails("2fa/enable", { challenge: token, code: code(result.secret) })
            ).toBe("invalid_token");
        }
        expect(await sessionsOf(person.id)).toHaveLength(1);
    });

    it("needs a code of the secret", async () => {
        const person = await newPerson();
        const challenge = await challengeOf(person.email);
        const client = browser();

        expect(await client.fails("2fa/enable", { challenge, code: "123456" })).toBe(
            "two_factor_not_set_up"
        );
        await client.ok("2fa/setup", { challenge });
        expect(await client.fails("2fa/enable", { challenge, code: "abcdef" })).toBe(
            "invalid_code"
        );
        expect(client.cookies.size).toBe(0);
        expect(await sessionsOf(person.id)).toEqual([]);
    });

    it("expires", async () => {
        const person = await newPerson();
        const challenge = await challengeOf(person.email);
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(Date.now() + 601_000);

        expect(await browser().fails("2fa/setup", { challenge })).toBe("invalid_token");
    });

    it("ends when the credentials of the user change", async () => {
        const person = await newPerson();
        const challenge = await challengeOf(person.email);
        await server.admin.setPassword(tenantId, person.id, "another password");

        expect(await browser().fails("2fa/setup", { challenge })).toBe("invalid_token");
    });

    it("is void for a user who was disabled", async () => {
        const person = await newPerson();
        const challenge = await challengeOf(person.email);
        await server.admin.disableUser(tenantId, person.id);

        expect(await browser().fails("2fa/setup", { challenge })).toBe("invalid_token");
    });

    it("belongs to its tenant", async () => {
        const person = await newPerson();
        const challenge = await challengeOf(person.email);
        const other = await newTenant();

        expect(await new Browser(other.tenantId, server).fails("2fa/setup", { challenge })).toBe(
            "invalid_token"
        );
    });

    it("is not a challenge for a code, and the other way around", async () => {
        const person = await newPerson();
        const challenge = await challengeOf(person.email);

        expect(await browser().fails("2fa/verify", { challenge, code: "123456" })).toBe(
            "invalid_token"
        );

        await enroll(browser(), { challenge });
        const forCode = (await browser().login(person.email)).challenge as string;
        expect(await browser().fails("2fa/setup", { challenge: forCode })).toBe("invalid_token");
    });

    it("is no session", async () => {
        const person = await newPerson();
        const challenge = await challengeOf(person.email);
        const client = browser();
        client.cookies.set("sequential-auth-challenge", challenge);

        expect(await client.fails("profile", { name: "nope" })).toBe("unauthenticated");
        expect(await browser().fails("profile", {}, { authorization: `Bearer ${challenge}` })).toBe(
            "unauthenticated"
        );
        client.cookies.set("sequential-refresh", challenge);
        expect(await client.fails("refresh")).toBe("unauthenticated");
    });

    it.each([42, null, "", "garbage"])("cannot be %j", async challenge => {
        expect(await browser().fails("2fa/setup", { challenge })).toBe("invalid_token");
    });

    it("is rate limited per user", async () => {
        const limited = newServer({
            ...options(),
            rateLimits: { verifyPerUser: { max: 3, windowSeconds: 60 } },
        });
        const person = await newPerson();
        const challenge = await challengeOf(person.email);
        const client = new Browser(tenantId, limited);

        await client.ok("2fa/setup", { challenge });
        expect(await client.fails("2fa/enable", { challenge, code: "abcdef" })).toBe(
            "invalid_code"
        );
        expect(await client.fails("2fa/enable", { challenge, code: "abcdef" })).toBe(
            "invalid_code"
        );
        expect(await client.fails("2fa/enable", { challenge, code: "abcdef" })).toBe(
            "rate_limited"
        );
        expect(await client.fails("2fa/setup", { challenge })).toBe("rate_limited");
    });

    it("lets only one of two concurrent enrollments win", async () => {
        for (let run = 0; run < 8; run++) {
            const person = await newPerson();
            const challenges = [await challengeOf(person.email), await challengeOf(person.email)];
            const { secret } = await browser().ok("2fa/setup", { challenge: challenges[0] });
            const counter = totpCounter(Date.now());
            const clients = [browser(), browser()];

            // two different codes, so that it is not the single use of a code which decides
            const responses = await Promise.all(
                clients.map((client, i) =>
                    client.post("2fa/enable", {
                        challenge: challenges[i],
                        code: totpCode(secret, counter - i),
                    })
                )
            );

            expect(responses.map(r => r.status).sort((a, b) => a - b)).toEqual([200, 400]);
            expect(clients.filter(c => c.cookies.has("sequential-refresh"))).toHaveLength(1);
            expect(await sessionsOf(person.id)).toHaveLength(1);
        }
    }, 60_000);
});

describe("sessions of a user who has to set up 2FA", () => {
    it("end when it becomes required for everyone", async () => {
        required = false;
        const person = await newPerson();
        const client = browser();
        await client.login(person.email);
        expect(await client.session()).not.toBeNull();

        required = true;

        expect(await client.session()).toBeNull();
        expect((await (await client.get("session")).json()) as object).toEqual({ session: null });
        expect(
            await server.getSession(
                new Headers({
                    host: `${tenantId}.localhost:3000`,
                    "x-forwarded-proto": "http",
                    authorization: `Bearer ${client.cookies.get("sequential-token")}`,
                })
            )
        ).toBeNull();
        await expect(
            server.call("POST profile", { name: "x" }, { headers: client.headers() })
        ).rejects.toMatchObject({ code: "unauthenticated" });
        expect(await client.fails("refresh")).toBe("unauthenticated");
        expect(client.cookies.has("sequential-refresh")).toBe(false);
    });

    it("are not renewed by withFreshSession, which removes the cookies", async () => {
        const person = await loggedInBefore();
        person.client.cookies.delete("sequential-token");

        let forwarded: string | null = "";
        const response = await server.withFreshSession(
            new Request(`${person.client.origin}/dashboard`, { headers: person.client.headers() }),
            headers => {
                forwarded = headers.get("cookie");
                return new Response("ok");
            }
        );

        expect(forwarded || "").not.toContain("sequential-refresh=");
        person.client.store(response);
        expect(person.client.cookies.size).toBe(0);
    });

    it("end when a role makes it required for them", async () => {
        required = ({ scopes }) => scopes.includes("auth:users:update");
        const person = await newPerson();
        const client = browser();
        await client.login(person.email);
        expect(await client.session()).not.toBeNull();

        await server.admin.setRoles(tenantId, person.id, ["support"]);

        expect(await client.session()).toBeNull();
        expect(await client.fails("refresh")).toBe("unauthenticated");
    });

    it("cannot set it up with the session, only with a new login", async () => {
        const person = await loggedInBefore();

        expect(await person.client.fails("2fa/setup", { password })).toBe("unauthenticated");
    });

    it("are revoked by a logout", async () => {
        const person = await loggedInBefore();
        expect(await sessionsOf(person.id)).toHaveLength(1);

        await person.client.ok("logout");

        expect(await sessionsOf(person.id)).toEqual([]);
    });

    it("are replaced once they have set it up", async () => {
        const person = await loggedInBefore();
        const old = person.client.cookies.get("sequential-refresh")!;

        await enroll(browser(), { challenge: await challengeOf(person.email) });

        const client = browser();
        client.cookies.set("sequential-refresh", old);
        expect(await client.fails("refresh")).toBe("unauthenticated");
    });
});

describe("turning 2FA off", () => {
    it("is refused while it is required", async () => {
        const person = await newPerson();
        const client = browser();
        const { secret } = await enroll(client, { challenge: await challengeOf(person.email) });

        expect(await client.fails("2fa/disable", { code: code(secret) })).toBe(
            "two_factor_enforced"
        );
        expect((await client.session())?.user.twoFactorEnabled).toBe(true);

        required = false;
        await client.ok("2fa/disable", { code: code(secret) });
        expect((await client.session())?.user.twoFactorEnabled).toBe(false);
    });

    it("is refused if it becomes required while the code is checked", async () => {
        const person = await newPerson();
        const client = browser();
        const { secret } = await enroll(client, { challenge: await challengeOf(person.email) });
        // the check before the code says no, the one once the user is locked says yes. Sessions
        // of enrolled users don't ask
        let calls = 0;
        required = () => ++calls > 1;

        expect(await client.fails("2fa/disable", { code: code(secret) })).toBe(
            "two_factor_enforced"
        );
        expect(calls).toBe(2);
        expect((await client.session())?.user.twoFactorEnabled).toBe(true);
    });

    it("by trusted code is possible, and leads to setting it up again", async () => {
        const person = await newPerson();
        const client = browser();
        await enroll(client, { challenge: await challengeOf(person.email) });

        await server.admin.disableTwoFactor(tenantId, person.id);

        expect(await client.session()).toBeNull();
        expect(await client.fails("refresh")).toBe("unauthenticated");
        const again = await enroll(browser(), { challenge: await challengeOf(person.email) });
        expect(again.session.user.twoFactorEnabled).toBe(true);
    });
});

describe("without the option", () => {
    it("2FA stays up to the user", async () => {
        expect((await new Browser(tenantId, authServer).login()).status).toBe("ok");
        expect(ownerId).toBeTruthy();
    });
});

describe("with the hooks", () => {
    it("useLogin, useSetupTwoFactor and useEnableTwoFactor end in an authenticated useSession", async () => {
        (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
        const person = await newPerson();
        const app = browser();
        const react = newAuthReact<typeof auth>({
            // what the browser does with a same-origin fetch: it sends the cookies along
            fetch: (async (url: string, init: RequestInit) => {
                const path = url.slice("/api/auth/".length);
                return init.method === "GET"
                    ? await app.get(path)
                    : await app.post(path, JSON.parse(init.body as string));
            }) as typeof fetch,
        });

        let hooks!: {
            session: ReturnType<typeof react.useSession>;
            login: ReturnType<typeof react.useLogin>;
            setup: ReturnType<typeof react.useSetupTwoFactor>;
            enable: ReturnType<typeof react.useEnableTwoFactor>;
        };
        const Probe = () => {
            hooks = {
                session: react.useSession(),
                login: react.useLogin(),
                setup: react.useSetupTwoFactor(),
                enable: react.useEnableTwoFactor(),
            };
            return null;
        };

        let renderer!: ReturnType<typeof create>;
        act(() => {
            renderer = create(createElement(Probe));
        });

        try {
            await vi.waitFor(() => expect(hooks.session.status).toBe("unauthenticated"));

            const result = await hooks.login.run({ email: person.email, password });
            if (result?.status !== "two_factor_setup_required") {
                throw new Error(`unexpected ${result?.status}`);
            }
            expect(hooks.session.status).toBe("unauthenticated");

            const { challenge } = result;
            const setup = await hooks.setup.run({ challenge });
            const enabled = await hooks.enable.run({ challenge, code: code(setup!.secret) });

            expect(enabled?.recoveryCodes).toHaveLength(10);
            await vi.waitFor(() => expect(hooks.session.status).toBe("authenticated"));
            expect(hooks.session.user?.id).toBe(person.id);
        } finally {
            act(() => renderer.unmount());
        }
    });
});
