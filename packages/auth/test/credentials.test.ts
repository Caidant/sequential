import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
    authServer,
    Browser,
    emails,
    lastEmail,
    newTenant,
    newUser,
    password,
    root,
    sq,
} from "./helpers";

describe("credentials", () => {
    let tenantId: string;
    let count = 0;

    beforeAll(async () => {
        ({ tenantId } = await newTenant());
    });

    afterEach(() => {
        vi.useRealTimers();
        emails.length = 0;
    });

    const user = async () => {
        const email = `user${++count}@example.com`;
        return { email, ...(await newUser(tenantId, email)) };
    };
    const canLogin = async (email: string, pass: string) =>
        (await new Browser(tenantId).post("login", { email, password: pass })).status === 200;

    it("stores passwords salted and hashed", async () => {
        const first = await user();
        const second = await user();
        const [a, b] = await Promise.all(
            [first, second].map(({ id }) => sq.getById(tenantId, root, "authCredentials", id))
        );

        expect(a!.passwordHash).toMatch(/^scrypt:32768:8:3:/);
        expect(a!.passwordHash).not.toBe(b!.passwordHash);
        expect(JSON.stringify([a, b])).not.toContain(password);
    });

    it("answers the same for a wrong password, an unknown user and a user without password", async () => {
        const { email } = await user();
        await authServer.admin.createUser(tenantId, { email: "sso-only@example.com" });

        const responses = await Promise.all(
            [
                { email, password: "wrong password" },
                { email: "nobody@example.com", password },
                { email: "sso-only@example.com", password },
                { email: "not an address", password },
            ].map(body => new Browser(tenantId).post("login", body))
        );

        for (const response of responses) {
            expect(response.status).toBe(401);
            expect(await response.json()).toEqual({
                error: { code: "invalid_credentials", message: "email or password is wrong" },
            });
        }
    });

    it("logs in whatever the case of the address", async () => {
        const { email } = await user();

        expect(await canLogin(email.toUpperCase(), password)).toBe(true);
    });

    describe("forgot password", () => {
        it("answers the same for unknown addresses, and sends them nothing", async () => {
            const { email } = await user();
            const browser = new Browser(tenantId);
            const known = await browser.post("password/forgot", { email });
            const unknown = await browser.post("password/forgot", { email: "who@example.com" });

            expect([known.status, await known.json()]).toEqual([
                unknown.status,
                await unknown.json(),
            ]);
            expect(emails.map(e => e.to)).toEqual([email]);
        });

        it("sends nothing to disabled users", async () => {
            const { email, id } = await user();
            await authServer.admin.disableUser(tenantId, id);

            await new Browser(tenantId).ok("password/forgot", { email });
            expect(emails).toEqual([]);
        });

        it("writes no event", async () => {
            const { email } = await user();
            const before = await sq.getAll(tenantId, root, "authCredentials", { metadata: "all" });

            await new Browser(tenantId).ok("password/forgot", { email });

            expect(await sq.getAll(tenantId, root, "authCredentials", { metadata: "all" })).toEqual(
                before
            );
        });
    });

    describe("reset", () => {
        const resetToken = async (email: string) => {
            await new Browser(tenantId).ok("password/forgot", { email });
            return lastEmail("resetPassword", email).token;
        };

        it("sets the new password and ends all sessions", async () => {
            const { email, browser } = await user();
            const token = await resetToken(email);

            await new Browser(tenantId).ok("password/reset", { token, password: "a new password" });

            expect(await browser.session()).toBeNull();
            expect(await canLogin(email, password)).toBe(false);
            expect(await canLogin(email, "a new password")).toBe(true);
        });

        it("works once", async () => {
            const { email } = await user();
            const token = await resetToken(email);
            await new Browser(tenantId).ok("password/reset", { token, password: "a new password" });

            expect(
                await new Browser(tenantId).fails("password/reset", {
                    token,
                    password: "another password",
                })
            ).toBe("invalid_token");
            expect(await canLogin(email, "another password")).toBe(false);
        });

        it("works once when it is used several times at once", async () => {
            const { email } = await user();
            const token = await resetToken(email);

            const responses = await Promise.all(
                Array.from({ length: 4 }, (_, index) =>
                    new Browser(tenantId).post("password/reset", {
                        token,
                        password: `new password ${index}`,
                    })
                )
            );

            expect(responses.filter(r => r.status === 200)).toHaveLength(1);
        });

        it("is invalid once the password was changed another way", async () => {
            const { email, id } = await user();
            const token = await resetToken(email);
            await authServer.admin.setPassword(tenantId, id, "set by support");

            expect(
                await new Browser(tenantId).fails("password/reset", {
                    token,
                    password: "a new password",
                })
            ).toBe("invalid_token");
        });

        it("expires", async () => {
            const { email } = await user();
            const token = await resetToken(email);

            vi.useFakeTimers({ toFake: ["Date"] });
            vi.setSystemTime(Date.now() + 3601_000);
            expect(
                await new Browser(tenantId).fails("password/reset", {
                    token,
                    password: "a new password",
                })
            ).toBe("invalid_token");
        });

        it("does not work in another tenant", async () => {
            const { email } = await user();
            const token = await resetToken(email);
            const other = await newTenant();

            expect(
                await new Browser(other.tenantId).fails("password/reset", {
                    token,
                    password: "a new password",
                })
            ).toBe("invalid_token");
        });

        it("keeps the link usable if the new password is too short", async () => {
            const { email } = await user();
            const token = await resetToken(email);

            expect(
                await new Browser(tenantId).fails("password/reset", { token, password: "short" })
            ).toBe("weak_password");
            await new Browser(tenantId).ok("password/reset", { token, password: "a new password" });
        });

        it("verifies the address of a user who was created unverified", async () => {
            const created = await authServer.admin.createUser(tenantId, {
                email: "created@example.com",
            });
            expect(created.emailVerified).toBe(false);

            const token = await resetToken("created@example.com");
            await new Browser(tenantId).ok("password/reset", { token, password: "a new password" });

            expect((await authServer.admin.getUser(tenantId, created.id))?.emailVerified).toBe(
                true
            );
        });
    });

    describe("change password", () => {
        it("keeps the current session and ends the others", async () => {
            const { email, browser } = await user();
            const other = new Browser(tenantId);
            await other.login(email);

            await browser.ok("password/change", {
                currentPassword: password,
                password: "a new password",
            });

            expect(await browser.session()).not.toBeNull();
            expect(await other.session()).toBeNull();
            expect(await canLogin(email, "a new password")).toBe(true);
        });

        it("needs the current password", async () => {
            const { email, browser } = await user();

            expect(
                await browser.fails("password/change", {
                    currentPassword: "wrong password",
                    password: "a new password",
                })
            ).toBe("invalid_credentials");
            expect(await canLogin(email, password)).toBe(true);
        });

        it("needs a session", async () => {
            expect(
                await new Browser(tenantId).fails("password/change", {
                    currentPassword: password,
                    password: "a new password",
                })
            ).toBe("unauthenticated");
        });

        it("invalidates reset links", async () => {
            const { email, browser } = await user();
            await browser.ok("password/forgot", { email });
            const { token } = lastEmail("resetPassword", email);

            await browser.ok("password/change", {
                currentPassword: password,
                password: "a new password",
            });

            expect(await browser.fails("password/reset", { token, password: "by the link" })).toBe(
                "invalid_token"
            );
        });
    });

    describe("change email", () => {
        const request = async (browser: Browser, email: string) => {
            await browser.ok("email/change", { email, password });
            return lastEmail("changeEmail", email);
        };

        it("changes the address once the link sent to it is opened", async () => {
            const { email, browser } = await user();
            const link = await request(browser, "moved@example.com");

            expect(link.url).toBe(
                `http://${tenantId}.localhost:3000/confirm-email?token=${link.token}`
            );
            expect((await browser.session())?.user.email).toBe(email);

            await browser.ok("email/confirm", { token: link.token });

            expect((await browser.session())?.user.email).toBe("moved@example.com");
            expect(await canLogin(email, password)).toBe(false);
            expect(await canLogin("moved@example.com", password)).toBe(true);
        });

        it("needs a reauthentication", async () => {
            const { browser } = await user();

            expect(await browser.fails("email/change", { email: "x@example.com" })).toBe(
                "reauthentication_required"
            );
            expect(emails).toEqual([]);
        });

        it("does not reveal that the address has a user, and tells its owner instead", async () => {
            const { browser } = await user();

            expect(
                await browser.ok("email/change", { email: "owner@example.com", password })
            ).toEqual({ status: "ok" });
            expect(emails.map(e => [e.type, e.to])).toEqual([
                ["accountExists", "owner@example.com"],
            ]);
        });

        it("fails if the address was taken before the link is opened", async () => {
            const { browser } = await user();
            const link = await request(browser, "contested@example.com");
            await authServer.admin.createUser(tenantId, { email: "contested@example.com" });

            expect(await browser.fails("email/confirm", { token: link.token })).toBe("email_taken");
        });

        it("gives the address to one user if two confirm it at once", async () => {
            const first = await user();
            const second = await user();
            const links = [
                await request(first.browser, "both@example.com"),
                await request(second.browser, "both@example.com"),
            ];

            const responses = await Promise.all(
                [first, second].map(({ browser }, index) =>
                    browser.post("email/confirm", { token: links[index]!.token })
                )
            );

            expect(responses.map(r => r.status).sort((a, b) => a - b)).toEqual([200, 409]);
            expect(
                await sq.getAll(tenantId, root, "authUsers", {
                    filter: { email: { eq: "both@example.com" } },
                })
            ).toHaveLength(1);
        });

        it("uses a link only once", async () => {
            const { browser } = await user();
            const link = await request(browser, "single@example.com");
            await browser.ok("email/confirm", { token: link.token });

            expect(await browser.fails("email/confirm", { token: link.token })).toBe(
                "invalid_token"
            );
        });

        it("is cancelled by a password change", async () => {
            const { browser } = await user();
            const link = await request(browser, "hijack@example.com");

            await browser.ok("password/change", {
                currentPassword: password,
                password: "a new password",
            });

            expect(await browser.fails("email/confirm", { token: link.token })).toBe(
                "invalid_token"
            );
        });
    });

    describe("profile", () => {
        it("changes the name and the fields a user may set, and keeps the others", async () => {
            const { id, browser } = await user();
            await authServer.admin.updateUser(tenantId, id, {
                name: "Before",
                fields: { seats: 5, costCenter: "cc1" },
            });

            const result = await browser.ok("profile", { fields: { department: "Legal" } });

            expect(result.user).toMatchObject({
                name: "Before",
                department: "Legal",
                seats: 5,
                costCenter: "cc1",
            });
            expect((await browser.ok("profile", { name: null })).user.name).toBeNull();
        });

        it("does not let users set fields of admins", async () => {
            const { browser } = await user();

            expect(await browser.fails("profile", { fields: { costCenter: "mine" } })).toBe(
                "forbidden"
            );
        });

        it("does not let users set anything else about themselves", async () => {
            const { browser } = await user();

            const result = await browser.ok("profile", {
                name: "Me",
                roles: ["owner"],
                emailVerified: true,
                email: "other@example.com",
            });

            expect(result.user.roles).toEqual(["member"]);
            expect(result.user.email).not.toBe("other@example.com");
        });
    });
});
