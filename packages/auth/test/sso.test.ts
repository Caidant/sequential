import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { github, microsoft, oidc } from "@/index";
import { safeReturnTo } from "@/server/sso";
import { totpCode, totpCounter } from "@/server/totp";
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

describe("sso", () => {
    let fake: FakeProvider;
    let server: ReturnType<typeof newServer>;
    let closed: ReturnType<typeof newServer>;
    let tenantId: string;
    let count = 0;
    const errors: unknown[] = [];

    beforeAll(async () => {
        fake = await startFakeProvider();
        const credentials = { clientId: "fake-client", clientSecret: CLIENT_SECRET };
        const providers = [
            oidc({ ...credentials, id: "fake", name: "Fake", issuer: fake.origin }),
            oidc({
                ...credentials,
                id: "manual",
                name: "Manual",
                issuer: fake.origin,
                autoLink: false,
            }),
            oidc({
                ...credentials,
                id: "sloppy",
                name: "Sloppy",
                issuer: fake.origin,
                trustEmail: false,
            }),
            {
                ...microsoft(credentials),
                issuer: `${fake.origin}/common/v2.0`,
            },
            {
                ...microsoft({ ...credentials, id: "entra", tenant: "contoso" }),
                issuer: `${fake.origin}/entra-single/v2.0`,
            },
            {
                ...microsoft({
                    ...credentials,
                    id: "entra-trusted",
                    tenant: "contoso",
                    trustEmail: true,
                }),
                issuer: `${fake.origin}/entra-single/v2.0`,
            },
            {
                ...microsoft({
                    ...credentials,
                    id: "entra-link",
                    tenant: "contoso",
                    autoLink: true,
                }),
                issuer: `${fake.origin}/entra-single/v2.0`,
            },
            github({ ...credentials, url: `${fake.origin}/gh`, apiUrl: `${fake.origin}/gh/api` }),
        ];
        const onError = (error: unknown) => {
            errors.push(error);
        };
        server = newServer({ providers, onError });
        closed = newServer({ providers, onError, registration: "invite" });
        ({ tenantId } = await newTenant());
    });

    afterAll(async () => {
        await fake.close();
    });

    afterEach(() => {
        vi.useRealTimers();
        emails.length = 0;
        errors.length = 0;
    });

    interface Account {
        sub?: string;
        email?: string;
        email_verified?: boolean;
        name?: string;
        [claim: string]: unknown;
    }

    const newAccount = (claims: Account = {}) => {
        count++;
        return {
            sub: `subject-${count}`,
            email: `sso${count}@example.com`,
            email_verified: true,
            name: "Sam",
            ...claims,
        };
    };

    const newBrowser = (using = server) => new Browser(tenantId, using);

    /** the url of the provider which the browser is sent to */
    const start = async (browser: Browser, provider = "fake", query = "") => {
        const response = await browser.get(`sso/${provider}${query}`);
        expect(response.status).toBe(302);
        return response.headers.get("location")!;
    };

    /** the browser comes back from the provider */
    const callback = async (browser: Browser, url: URL) => {
        const response = await browser.get(url.href.slice(`${browser.origin}/api/auth/`.length));
        expect(response.status).toBe(302);
        return new URL(response.headers.get("location")!);
    };

    const loginWith = async (
        claims: Record<string, unknown>,
        options: { provider?: string; query?: string; browser?: Browser } = {}
    ) => {
        const browser = options.browser ?? newBrowser();
        const url = await start(browser, options.provider, options.query);
        const location = await callback(browser, fake.authorize(url, { claims }));

        return {
            browser,
            location,
            error: location.searchParams.get("error"),
            session: await browser.session(),
        };
    };

    describe("start", () => {
        it("sends the browser to the provider with state, nonce and PKCE, and binds it with a cookie", async () => {
            const browser = newBrowser();
            const url = new URL(await start(browser));

            expect(url.origin + url.pathname).toBe(`${fake.origin}/authorize`);
            expect(Object.fromEntries(url.searchParams)).toEqual({
                client_id: "fake-client",
                redirect_uri: `${browser.origin}/api/auth/sso/fake/callback`,
                response_type: "code",
                scope: "openid email profile",
                state: expect.stringMatching(/.{20,}/),
                nonce: expect.stringMatching(/.{20,}/),
                code_challenge: expect.stringMatching(/.{40,}/),
                code_challenge_method: "S256",
            });
            expect(browser.cookies.has("sequential-auth-sso")).toBe(true);
            expect(browser.cookies.get("sequential-auth-sso")).not.toContain(
                url.searchParams.get("state")!
            );
        });

        it("goes to the login page for a provider which is not configured", async () => {
            const location = await start(newBrowser(), "nope");

            expect(location).toBe(
                `http://${tenantId}.localhost:3000/login?error=provider_not_found`
            );
        });

        it("lists the configured providers", async () => {
            const response = await newBrowser().get("providers");
            const { providers } = (await response.json()) as { providers: object[] };

            expect(providers).toContainEqual({ id: "fake", name: "Fake" });
            expect(JSON.stringify(providers)).not.toContain(CLIENT_SECRET);
        });
    });

    describe("registration", () => {
        it("creates a user for a verified address, logs in and returns to the app", async () => {
            const account = newAccount();
            const result = await loginWith(account, { query: "?returnTo=%2Fdashboard%3Ftab%3D2" });

            expect(result.location.href).toBe(`http://${tenantId}.localhost:3000/dashboard?tab=2`);
            expect(result.session?.user).toMatchObject({
                email: account.email,
                name: "Sam",
                roles: ["member"],
                emailVerified: true,
            });
            expect(result.browser.cookies.has("sequential-auth-sso")).toBe(false);
        });

        it("finds the same user by the subject later, whatever the address is then", async () => {
            const account = newAccount();
            const first = await loginWith(account);
            const second = await loginWith({ ...account, email: "changed@example.com" });

            expect(second.session?.user.id).toBe(first.session?.user.id);
            expect(second.session?.user.email).toBe(account.email);
        });

        it("does not store the subject in plain text", async () => {
            const account = newAccount();
            const { session } = await loginWith(account);
            const row = await sq.getById(tenantId, root, "authCredentials", session!.user.id);

            expect(row?.identities).toEqual([expect.stringMatching(/^fake:/)]);
            expect(JSON.stringify(row)).not.toContain(account.sub);
        });

        it("is refused for an address which is not verified", async () => {
            const result = await loginWith(newAccount({ email_verified: false }));

            expect(result.error).toBe("email_not_verified");
            expect(result.session).toBeNull();
        });

        it("is refused for a provider whose addresses are not trusted", async () => {
            const result = await loginWith(newAccount(), { provider: "sloppy" });

            expect(result.error).toBe("email_not_verified");
        });

        it("is refused without open registration, and creates nothing", async () => {
            const account = newAccount();
            const result = await loginWith(account, { browser: newBrowser(closed) });

            expect(result.error).toBe("registration_closed");
            expect(await authServer.admin.getUserByEmail(tenantId, account.email)).toBeNull();
        });

        it("asks the userinfo endpoint if the id token has no address", async () => {
            const browser = newBrowser();
            const url = await start(browser);
            await callback(
                browser,
                fake.authorize(url, {
                    claims: { sub: "userinfo-user" },
                    userinfo: { email: "from-userinfo@example.com", email_verified: true },
                })
            );

            expect((await browser.session())?.user.email).toBe("from-userinfo@example.com");
        });

        it("creates one user if the same account logs in several times at once", async () => {
            const account = newAccount();
            const flows = await Promise.all(
                Array.from({ length: 3 }, async () => {
                    const browser = newBrowser();
                    return {
                        browser,
                        url: fake.authorize(await start(browser), { claims: account }),
                    };
                })
            );

            await Promise.all(flows.map(({ browser, url }) => callback(browser, url)));

            expect(
                await sq.getAll(tenantId, root, "authUsers", {
                    filter: { email: { eq: account.email } },
                })
            ).toHaveLength(1);
        });
    });

    describe("a callback is refused", () => {
        it("without the cookie of the browser which started it", async () => {
            const url = fake.authorize(await start(newBrowser()), { claims: newAccount() });
            const victim = newBrowser();

            const response = await victim.get(`sso/fake/callback${url.search}`);

            expect(await response.json()).toMatchObject({ error: { code: "sso_failed" } });
            expect(victim.cookies.size).toBe(0);
        });

        it("with the state of another flow", async () => {
            const browser = newBrowser();
            const url = fake.authorize(await start(browser), { claims: newAccount() });
            url.searchParams.set("state", "another-state");

            expect((await callback(browser, url)).searchParams.get("error")).toBe("sso_failed");
            expect(await browser.session()).toBeNull();
        });

        it("with another nonce in the id token", async () => {
            const browser = newBrowser();
            const url = fake.authorize(await start(browser), {
                claims: newAccount(),
                nonce: "replayed",
            });

            expect((await callback(browser, url)).searchParams.get("error")).toBe("sso_failed");
        });

        it("with an id token which the provider has not signed", async () => {
            const browser = newBrowser();
            const url = fake.authorize(await start(browser), {
                claims: newAccount(),
                forged: true,
            });

            expect((await callback(browser, url)).searchParams.get("error")).toBe("sso_failed");
        });

        it("with an id token for another client", async () => {
            const result = await loginWith(newAccount({ aud: "another-client" }));

            expect(result.error).toBe("sso_failed");
        });

        it("at the path of another provider", async () => {
            const browser = newBrowser();
            const url = fake.authorize(await start(browser), { claims: newAccount() });
            url.pathname = url.pathname.replace("/fake/", "/manual/");

            expect((await callback(browser, url)).searchParams.get("error")).toBe("sso_failed");
        });

        it("in another tenant", async () => {
            const browser = newBrowser();
            const url = fake.authorize(await start(browser), { claims: newAccount() });
            const other = await newTenant();
            const foreign = new Browser(other.tenantId, server);
            foreign.cookies = new Map(browser.cookies);

            const response = await foreign.get(`sso/fake/callback${url.search}`);

            expect(await response.json()).toMatchObject({ error: { code: "sso_failed" } });
        });

        it("after the flow has expired", async () => {
            const browser = newBrowser();
            const url = fake.authorize(await start(browser), { claims: newAccount() });

            vi.useFakeTimers({ toFake: ["Date"] });
            vi.setSystemTime(Date.now() + 601_000);
            const response = await browser.get(`sso/fake/callback${url.search}`);

            expect(await response.json()).toMatchObject({ error: { code: "sso_failed" } });
        });

        it("if the user cancelled, without reporting an error", async () => {
            const browser = newBrowser();
            const url = new URL(await start(browser));

            const location = await callback(
                browser,
                new URL(
                    `${browser.origin}/api/auth/sso/fake/callback?error=access_denied&state=${url.searchParams.get("state")}`
                )
            );

            expect(location.searchParams.get("error")).toBe("sso_failed");
            expect(errors).toEqual([]);
        });
    });

    describe("returnTo", () => {
        it.each([
            "https://evil.example/",
            "//evil.example",
            "/\\evil.example",
            "/\t/evil.example",
            "javascript:alert(1)",
            "evil",
            "/..//evil.example",
        ])("never leaves the app: %j", value => {
            expect(safeReturnTo(value)).toBe("/");
        });

        it.each(["/", "/dashboard", "/a/b?c=1#d"])("keeps %s", value => {
            expect(safeReturnTo(value)).toBe(value);
        });

        it("is checked in the flow", async () => {
            const result = await loginWith(newAccount(), {
                query: `?returnTo=${encodeURIComponent("//evil.example/phish")}`,
            });

            expect(result.location.href).toBe(`http://${tenantId}.localhost:3000/`);
        });
    });

    describe("existing users", () => {
        const existing = async (options: { verified?: boolean } = {}) => {
            count++;
            return await authServer.admin.createUser(tenantId, {
                email: `existing${count}@example.com`,
                password,
                emailVerified: options.verified ?? true,
            });
        };

        it("are linked by a verified address of a provider which is trusted with that", async () => {
            const user = await existing();
            const result = await loginWith(newAccount({ email: user.email }));

            expect(result.session?.user.id).toBe(user.id);
            const identities = await (await result.browser.get("identities")).json();
            expect(identities).toEqual({ hasPassword: true, providers: ["fake"] });
        });

        it("are not linked by an address which is not verified", async () => {
            const user = await existing();
            const result = await loginWith(
                newAccount({ email: user.email, email_verified: false })
            );

            expect(result.error).toBe("email_not_verified");
            expect(result.session).toBeNull();
        });

        it("are not linked while their own address is not verified", async () => {
            const user = await existing({ verified: false });
            const result = await loginWith(newAccount({ email: user.email }));

            expect(result.error).toBe("account_exists");
        });

        it("are not linked by a provider without autoLink", async () => {
            const user = await existing();
            const result = await loginWith(newAccount({ email: user.email }), {
                provider: "manual",
            });

            expect(result.error).toBe("account_exists");
        });

        it("cannot log in while they are disabled", async () => {
            const account = newAccount();
            const { session } = await loginWith(account);
            await authServer.admin.disableUser(tenantId, session!.user.id);

            expect((await loginWith(account)).error).toBe("user_disabled");
        });
    });

    describe("two-factor", () => {
        const enabledUser = async () => {
            count++;
            const email = `secure${count}@example.com`;
            const user = await authServer.admin.createUser(tenantId, {
                email,
                password,
                emailVerified: true,
            });
            const browser = newBrowser();
            await browser.login(email);
            const { secret } = await browser.ok("2fa/setup", { password });
            await browser.ok("2fa/enable", { code: totpCode(secret, totpCounter(Date.now()) - 1) });

            return { id: user.id, email, secret: secret as string };
        };

        it("is needed after the provider, and the account is only linked afterwards", async () => {
            const user = await enabledUser();
            const result = await loginWith(newAccount({ email: user.email }), {
                query: "?returnTo=/dashboard",
            });

            expect(result.location.href).toBe(
                `http://${tenantId}.localhost:3000/login/two-factor?returnTo=%2Fdashboard`
            );
            expect(result.session).toBeNull();
            expect(result.browser.cookies.has("sequential-auth-challenge")).toBe(true);
            expect(
                (await sq.getById(tenantId, root, "authCredentials", user.id))?.identities
            ).toEqual([]);

            const verified = await result.browser.ok("2fa/verify", {
                code: totpCode(user.secret, totpCounter(Date.now()) + 1),
            });

            expect(verified.status).toBe("ok");
            expect(result.browser.cookies.has("sequential-auth-challenge")).toBe(false);
            expect(
                (await sq.getById(tenantId, root, "authCredentials", user.id))?.identities
            ).toHaveLength(1);
        });

        it("is needed for an account which is linked already", async () => {
            const account = newAccount();
            const first = await loginWith(account);
            const { secret } = await first.browser.ok("2fa/setup");
            await first.browser.ok("2fa/enable", {
                code: totpCode(secret, totpCounter(Date.now())),
            });

            const again = await loginWith(account);

            expect(again.location.pathname).toBe("/login/two-factor");
            expect(again.session).toBeNull();
        });
    });

    describe("invitations", () => {
        const invite = async () => {
            count++;
            const email = `guest${count}@example.com`;
            await authServer.admin.invite(tenantId, { email, roles: ["support"] });
            return lastEmail("invite", email);
        };

        const accept = (token: string, claims: Account) =>
            loginWith(newAccount(claims), {
                browser: newBrowser(closed),
                query: `?invite=${encodeURIComponent(token)}`,
            });

        it("are accepted with a provider which has verified the invited address", async () => {
            const sent = await invite();
            const result = await accept(sent.token, { email: sent.to });

            expect(result.session?.user).toMatchObject({
                email: sent.to,
                roles: ["support"],
                emailVerified: true,
            });
        });

        it("are not accepted with the account of another address", async () => {
            const sent = await invite();
            const account = newAccount();
            const result = await accept(sent.token, account);

            expect(result.error).toBe("email_mismatch");
            expect(result.session).toBeNull();
            expect(await authServer.admin.getUserByEmail(tenantId, sent.to)).toBeNull();
            // and the account is not linked to anything
            expect((await loginWith(account, { browser: newBrowser(closed) })).error).toBe(
                "registration_closed"
            );
        });

        it("cannot capture the provider account of an existing user", async () => {
            const victim = newAccount();
            const first = await loginWith(victim);
            const stranger = newAccount();
            await authServer.admin.invite(tenantId, {
                email: `attacker${count}@example.com`,
                roles: ["member"],
            });
            const { token } = lastEmail("invite");

            const hit = await loginWith(stranger, {
                query: `?invite=${encodeURIComponent(token)}`,
            });
            expect(hit.error).toBe("email_mismatch");
            expect((await loginWith(victim)).session?.user.id).toBe(first.session!.user.id);
        });

        it.each([false, undefined])(
            "are not accepted with an address which is not verified (%s)",
            async verified => {
                const sent = await invite();
                const result = await accept(sent.token, {
                    email: sent.to,
                    email_verified: verified as never,
                });

                expect(result.error).toBe("email_not_verified");
                expect(result.session).toBeNull();
            }
        );

        it("cannot be used twice", async () => {
            const sent = await invite();
            await accept(sent.token, { email: sent.to });

            expect((await accept(sent.token, { email: sent.to })).error).toBe("invalid_token");
        });

        it("are checked before the browser is sent away", async () => {
            expect(await start(newBrowser(), "fake", "?invite=garbage")).toBe(
                `http://${tenantId}.localhost:3000/login?error=invalid_token`
            );
        });
    });

    describe("linking", () => {
        const loggedIn = async () => {
            count++;
            const email = `linker${count}@example.com`;
            const user = await authServer.admin.createUser(tenantId, { email, password });
            const browser = newBrowser();
            await browser.login(email);

            return { id: user.id, browser };
        };

        const link = async (browser: Browser, claims: Account, provider = "manual") => {
            const { url } = await browser.ok("sso/link", {
                provider,
                password,
                returnTo: "/settings",
            });
            return await callback(browser, fake.authorize(url, { claims }));
        };

        it("adds the provider to the logged in user, whatever its address is", async () => {
            const { id, browser } = await loggedIn();
            const account = newAccount({ email_verified: false });

            expect((await link(browser, account)).href).toBe(`${browser.origin}/settings`);
            expect(await (await browser.get("identities")).json()).toEqual({
                hasPassword: true,
                providers: ["manual"],
            });
            expect((await loginWith(account, { provider: "manual" })).session?.user.id).toBe(id);
        });

        it("needs a reauthentication", async () => {
            const { browser } = await loggedIn();

            expect(await browser.fails("sso/link", { provider: "manual" })).toBe(
                "reauthentication_required"
            );
        });

        it("fails for an account which belongs to another user", async () => {
            const account = newAccount();
            await loginWith(account, { provider: "manual" });
            const { browser } = await loggedIn();

            expect((await link(browser, account)).searchParams.get("error")).toBe(
                "identity_in_use"
            );
        });

        it("fails if the session which started it is over", async () => {
            const { browser } = await loggedIn();
            const { url } = await browser.ok("sso/link", { provider: "manual", password });
            const flowCookie = browser.cookies.get("sequential-auth-sso")!;
            await browser.ok("logout");
            browser.cookies.set("sequential-auth-sso", flowCookie);

            const location = await callback(browser, fake.authorize(url, { claims: newAccount() }));

            expect(location.searchParams.get("error")).toBe("unauthenticated");
        });

        it("is undone by unlinking", async () => {
            const { browser } = await loggedIn();
            await link(browser, newAccount());

            await browser.ok("sso/unlink", { provider: "manual", password });

            expect(await (await browser.get("identities")).json()).toEqual({
                hasPassword: true,
                providers: [],
            });
            expect(await browser.fails("sso/unlink", { provider: "manual", password })).toBe(
                "not_found"
            );
        });

        it("cannot remove the last way to log in", async () => {
            const { browser } = await loginWith(newAccount());

            expect(await browser.fails("sso/unlink", { provider: "fake" })).toBe(
                "last_login_method"
            );
        });

        it("cannot remove both of the last two ways at once", async () => {
            const { browser } = await loginWith(newAccount());
            const { url } = await browser.ok("sso/link", { provider: "manual" });
            await callback(browser, fake.authorize(url, { claims: newAccount() }));

            const responses = await Promise.all([
                browser.post("sso/unlink", { provider: "fake" }),
                browser.post("sso/unlink", { provider: "manual" }),
            ]);

            expect(responses.map(r => r.status).sort((a, b) => a - b)).toEqual([200, 409]);
        });

        it("asks users without a password to have logged in recently", async () => {
            const { browser } = await loginWith(newAccount());

            vi.useFakeTimers({ toFake: ["Date"] });
            vi.setSystemTime(Date.now() + 700_000);

            expect(await browser.fails("sso/link", { provider: "manual" })).toBe(
                "reauthentication_required"
            );
        });

        it("lets users without a password not change their password without the email", async () => {
            const { browser } = await loginWith(newAccount());

            expect(
                await browser.fails("password/change", {
                    currentPassword: "anything",
                    password: "a new password",
                })
            ).toBe("password_not_set");
        });
    });

    describe("microsoft", () => {
        const tid = "11111111-2222-3333-4444-555555555555";
        const claims = (extra: Record<string, unknown> = {}) => ({
            ...newAccount(),
            iss: `${fake.origin}/${tid}/v2.0`,
            tid,
            email_verified: undefined,
            ...extra,
        });

        it("does not create users from the email claim of any tenant", async () => {
            const result = await loginWith(claims(), { provider: "microsoft" });

            expect(result.error).toBe("email_not_verified");
        });

        it("creates users whose domain Microsoft says is verified", async () => {
            const result = await loginWith(claims({ xms_edov: true }), { provider: "microsoft" });

            expect(result.session).not.toBeNull();
        });

        it.each([{}, { xms_edov: true }, { email_verified: true }])(
            "never links an existing user by the address from a multi-tenant app (%j)",
            async extra => {
                const email = `victim${++count}@example.com`;
                const victim = await authServer.admin.createUser(tenantId, {
                    email,
                    password,
                    emailVerified: true,
                });

                const result = await loginWith(claims({ email, ...extra }), {
                    provider: "microsoft",
                });

                expect(result.session).toBeNull();
                expect(["email_not_verified", "account_exists"]).toContain(result.error);
                expect(
                    (await sq.getById(tenantId, root, "authCredentials", victim.id))?.identities
                ).toEqual([]);
            }
        );

        it("rejects a token whose issuer is not the one of its tenant", async () => {
            const result = await loginWith(
                claims({ iss: `${fake.origin}/99999999-2222-3333-4444-555555555555/v2.0` }),
                { provider: "microsoft" }
            );

            expect(result.error).toBe("sso_failed");
        });

        it("rejects a token without a tenant", async () => {
            const result = await loginWith(claims({ tid: undefined }), { provider: "microsoft" });

            expect(result.error).toBe("sso_failed");
        });

        const single = (extra: Record<string, unknown> = {}) =>
            claims({ iss: `${fake.origin}/entra-single/v2.0`, ...extra });

        it("does not trust the email claim of a single configured tenant either", async () => {
            const result = await loginWith(single(), { provider: "entra" });

            expect(result.error).toBe("email_not_verified");
            expect(result.session).toBeNull();
        });

        it("trusts it with xms_edov", async () => {
            const result = await loginWith(single({ xms_edov: true }), { provider: "entra" });

            expect(result.session?.user.emailVerified).toBe(true);
        });

        it("trusts it with trustEmail", async () => {
            const result = await loginWith(single(), { provider: "entra-trusted" });

            expect(result.session?.user.emailVerified).toBe(true);
        });

        it("does not link existing users by default, also with a verified address", async () => {
            const email = `boss${++count}@example.com`;
            await authServer.admin.createUser(tenantId, { email, emailVerified: true });

            const result = await loginWith(single({ email, xms_edov: true }), {
                provider: "entra",
            });
            expect(result.error).toBe("account_exists");
        });

        it("links existing users with autoLink, if the address is verified", async () => {
            const email = `boss${++count}@example.com`;
            const user = await authServer.admin.createUser(tenantId, {
                email,
                emailVerified: true,
            });

            expect((await loginWith(single({ email }), { provider: "entra-link" })).error).toBe(
                "email_not_verified"
            );
            const result = await loginWith(single({ email, xms_edov: true }), {
                provider: "entra-link",
            });
            expect(result.session?.user.id).toBe(user.id);
        });
    });

    describe("github", () => {
        const loginWithGithub = async (user: object, list: object[]) => {
            const browser = newBrowser();
            const url = await start(browser, "github");
            const location = await callback(
                browser,
                fake.authorize(url, { claims: {}, github: { user, emails: list } })
            );

            return {
                error: location.searchParams.get("error"),
                session: await browser.session(),
            };
        };

        it("takes the primary address which GitHub has verified", async () => {
            const result = await loginWithGithub(
                { id: 4711, login: "octo", name: null, email: "claimed@example.com" },
                [
                    { email: "other@example.com", primary: false, verified: true },
                    { email: "Octo@example.com", primary: true, verified: true },
                ]
            );

            expect(result.session?.user).toMatchObject({ email: "octo@example.com", name: "octo" });
        });

        it("ignores the address of the profile and addresses which are not verified", async () => {
            const result = await loginWithGithub(
                { id: 4712, login: "liar", email: "owner@example.com" },
                [
                    { email: "owner@example.com", primary: true, verified: false },
                    { email: "other@example.com", primary: false, verified: true },
                ]
            );

            expect(result.error).toBe("email_not_verified");
            expect(result.session).toBeNull();
        });

        it("knows the user by the id of the account", async () => {
            const emailsOf = [{ email: "renamer@example.com", primary: true, verified: true }];
            const first = await loginWithGithub({ id: 4713, login: "before" }, emailsOf);
            const second = await loginWithGithub({ id: 4713, login: "after" }, [
                { email: "brand-new@example.com", primary: true, verified: true },
            ]);

            expect(second.session?.user.id).toBe(first.session?.user.id);
        });
    });
});
