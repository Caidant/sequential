import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { totpCode, totpCounter } from "@/server/totp";
import { authServer, Browser, emails, lastEmail, newTenant, password, root, sq } from "./helpers";

describe("two-factor authentication", () => {
    let tenantId: string;
    let count = 0;

    beforeAll(async () => {
        ({ tenantId } = await newTenant());
    });

    beforeEach(() => {
        vi.useFakeTimers({ toFake: ["Date"] });
    });

    afterEach(() => {
        vi.useRealTimers();
        emails.length = 0;
    });

    /** a code which was not used yet: every one is of a later period */
    const code = (secret: string) => {
        vi.setSystemTime(Date.now() + 30_000);
        return totpCode(secret, totpCounter(Date.now()));
    };

    const newUser = async () => {
        const email = `user${++count}@example.com`;
        const user = await authServer.admin.createUser(tenantId, {
            email,
            password,
            emailVerified: true,
        });
        const browser = new Browser(tenantId);
        await browser.login(email);

        return { id: user.id, email, browser };
    };

    const enabledUser = async () => {
        const user = await newUser();
        const { secret } = await user.browser.ok("2fa/setup", { password });
        const { recoveryCodes } = await user.browser.ok("2fa/enable", { code: code(secret) });

        return { ...user, secret, recoveryCodes: recoveryCodes as string[] };
    };

    const challengeFor = async (email: string) => {
        const browser = new Browser(tenantId);
        const result = await browser.login(email);
        expect(result).toEqual({ status: "two_factor_required", challenge: expect.any(String) });
        expect(browser.cookies.size).toBe(0);

        return { browser, challenge: result.challenge as string };
    };

    describe("setup", () => {
        it("returns a secret and an otpauth uri, and is only on after a code", async () => {
            const { browser, email } = await newUser();
            const { secret, uri } = await browser.ok("2fa/setup", { password });

            expect(secret).toMatch(/^[A-Z2-7]{32}$/);
            expect(uri).toBe(
                `otpauth://totp/${tenantId}.localhost:${encodeURIComponent(email)}?secret=${secret}&issuer=${tenantId}.localhost&algorithm=SHA1&digits=6&period=30`
            );
            expect((await new Browser(tenantId).login(email)).status).toBe("ok");

            const { recoveryCodes } = await browser.ok("2fa/enable", { code: code(secret) });
            expect(recoveryCodes).toHaveLength(10);
            expect((await browser.session())?.user.twoFactorEnabled).toBe(true);
            expect((await new Browser(tenantId).login(email)).status).toBe("two_factor_required");
        });

        it("needs a reauthentication", async () => {
            const { browser } = await newUser();

            expect(await browser.fails("2fa/setup")).toBe("reauthentication_required");
            expect(await browser.fails("2fa/setup", { password: "wrong password" })).toBe(
                "invalid_credentials"
            );
        });

        it("is not enabled by a wrong code, or without a setup", async () => {
            const { browser, email } = await newUser();

            expect(await browser.fails("2fa/enable", { code: "123456" })).toBe(
                "two_factor_not_set_up"
            );
            const { secret } = await browser.ok("2fa/setup", { password });
            const wrong = totpCode(secret, totpCounter(Date.now()) + 1000);
            expect(await browser.fails("2fa/enable", { code: wrong })).toBe("invalid_code");
            expect((await new Browser(tenantId).login(email)).status).toBe("ok");
        });

        it("cannot replace the secret of someone who has it on", async () => {
            const { browser } = await enabledUser();

            expect(await browser.fails("2fa/setup", { password })).toBe(
                "two_factor_already_enabled"
            );
        });

        it("ends the other sessions, which have never seen a second factor", async () => {
            const { browser, email } = await newUser();
            const other = new Browser(tenantId);
            await other.login(email);

            const { secret } = await browser.ok("2fa/setup", { password });
            await browser.ok("2fa/enable", { code: code(secret) });

            expect(await other.session()).toBeNull();
            expect(await browser.session()).not.toBeNull();
        });

        it("stores the secret encrypted and the recovery codes hashed", async () => {
            const { id, secret, recoveryCodes } = await enabledUser();
            const row = await sq.getById(tenantId, root, "authCredentials", id);

            expect(row?.totpSecret).toMatch(/^v1:/);
            expect(JSON.stringify(row)).not.toContain(secret);
            for (const recoveryCode of recoveryCodes) {
                expect(JSON.stringify(row)).not.toContain(recoveryCode);
            }
        });
    });

    describe("login", () => {
        it("needs the challenge and a code", async () => {
            const { email, secret } = await enabledUser();
            const { browser, challenge } = await challengeFor(email);

            const result = await browser.ok("2fa/verify", { challenge, code: code(secret) });

            expect(result.status).toBe("ok");
            expect((await browser.session())?.user.email).toBe(email);
        });

        it("rejects a wrong code", async () => {
            const { email, secret } = await enabledUser();
            const { browser, challenge } = await challengeFor(email);
            const wrong = totpCode(secret, totpCounter(Date.now()) + 1000);

            expect(await browser.fails("2fa/verify", { challenge, code: wrong })).toBe(
                "invalid_code"
            );
            expect(browser.cookies.size).toBe(0);
        });

        it("accepts a code only once", async () => {
            const { email, secret } = await enabledUser();
            const first = await challengeFor(email);
            const second = await challengeFor(email);
            const used = code(secret);

            await first.browser.ok("2fa/verify", { challenge: first.challenge, code: used });

            expect(
                await second.browser.fails("2fa/verify", {
                    challenge: second.challenge,
                    code: used,
                })
            ).toBe("invalid_code");
        });

        it("accepts a code only once when it is sent several times at once", async () => {
            const { email, secret } = await enabledUser();
            const { challenge } = await challengeFor(email);
            const used = code(secret);

            const responses = await Promise.all(
                Array.from({ length: 5 }, () =>
                    new Browser(tenantId).post("2fa/verify", { challenge, code: used })
                )
            );

            expect(responses.filter(r => r.status === 200)).toHaveLength(1);
        });

        it("expires", async () => {
            const { email, secret } = await enabledUser();
            const { browser, challenge } = await challengeFor(email);

            vi.setSystemTime(Date.now() + 301_000);
            expect(await browser.fails("2fa/verify", { challenge, code: code(secret) })).toBe(
                "invalid_token"
            );
        });

        it("is invalid once the password was changed", async () => {
            const { id, email, secret } = await enabledUser();
            const { browser, challenge } = await challengeFor(email);

            await authServer.admin.setPassword(tenantId, id, "a new password");

            expect(await browser.fails("2fa/verify", { challenge, code: code(secret) })).toBe(
                "invalid_token"
            );
        });

        it("is invalid once the user was disabled", async () => {
            const { id, email, secret } = await enabledUser();
            const { browser, challenge } = await challengeFor(email);

            await authServer.admin.disableUser(tenantId, id);

            expect(await browser.fails("2fa/verify", { challenge, code: code(secret) })).toBe(
                "invalid_token"
            );
        });

        it("does not accept the challenge of another tenant", async () => {
            const { email, secret } = await enabledUser();
            const { challenge } = await challengeFor(email);
            const other = await newTenant();

            expect(
                await new Browser(other.tenantId).fails("2fa/verify", {
                    challenge,
                    code: code(secret),
                })
            ).toBe("invalid_token");
        });

        it("limits how many codes can be tried", async () => {
            const { email, secret } = await enabledUser();
            const { browser, challenge } = await challengeFor(email);
            const wrong = totpCode(secret, totpCounter(Date.now()) + 1000);
            const codes = [];

            for (let attempt = 0; attempt < 12; attempt++) {
                codes.push(await browser.fails("2fa/verify", { challenge, code: wrong }));
            }

            // the setup and the enabling were two of the ten attempts
            expect(codes.filter(c => c === "invalid_code").length).toBeLessThanOrEqual(10);
            expect(codes.at(-1)).toBe("rate_limited");
            expect(await browser.fails("2fa/verify", { challenge, code: code(secret) })).toBe(
                "rate_limited"
            );
        });
    });

    describe("recovery codes", () => {
        it("log in once each, however they are typed", async () => {
            const { email, recoveryCodes } = await enabledUser();
            const first = await challengeFor(email);
            const typed = recoveryCodes[0]!.toUpperCase().replace("-", " ");

            expect(
                (await first.browser.ok("2fa/verify", { challenge: first.challenge, code: typed }))
                    .status
            ).toBe("ok");

            const second = await challengeFor(email);
            expect(
                await second.browser.fails("2fa/verify", {
                    challenge: second.challenge,
                    code: recoveryCodes[0],
                })
            ).toBe("invalid_code");
            expect(
                (
                    await second.browser.ok("2fa/verify", {
                        challenge: second.challenge,
                        code: recoveryCodes[1],
                    })
                ).status
            ).toBe("ok");
        });

        it("are replaced by new ones", async () => {
            const { browser, email, recoveryCodes, secret } = await enabledUser();

            const fresh = await browser.ok("2fa/recovery-codes", { code: code(secret) });
            expect(fresh.recoveryCodes).toHaveLength(10);

            const login = await challengeFor(email);
            expect(
                await login.browser.fails("2fa/verify", {
                    challenge: login.challenge,
                    code: recoveryCodes[0],
                })
            ).toBe("invalid_code");
            expect(
                (
                    await login.browser.ok("2fa/verify", {
                        challenge: login.challenge,
                        code: fresh.recoveryCodes[0],
                    })
                ).status
            ).toBe("ok");
        });

        it("are only replaced after a reauthentication", async () => {
            const { browser } = await enabledUser();

            expect(await browser.fails("2fa/recovery-codes")).toBe("reauthentication_required");
        });

        it("of one user do not work for another", async () => {
            const { recoveryCodes } = await enabledUser();
            const other = await enabledUser();
            const { browser, challenge } = await challengeFor(other.email);

            expect(await browser.fails("2fa/verify", { challenge, code: recoveryCodes[0] })).toBe(
                "invalid_code"
            );
        });
    });

    describe("disable", () => {
        it("needs a code, the password is not enough", async () => {
            const { browser, secret } = await enabledUser();

            expect(await browser.fails("2fa/disable")).toBe("reauthentication_required");
            expect(await browser.fails("2fa/disable", { password })).toBe(
                "reauthentication_required"
            );
            expect(await browser.fails("2fa/disable", { code: "000000x" })).toBe("invalid_code");
            expect((await browser.session())?.user.twoFactorEnabled).toBe(true);

            await browser.ok("2fa/disable", { code: code(secret) });
            expect((await browser.session())?.user.twoFactorEnabled).toBe(false);
        });

        it("works with a recovery code", async () => {
            const { browser, recoveryCodes } = await enabledUser();

            await browser.ok("2fa/disable", { code: recoveryCodes[3] });
        });

        it("fails if it is not on", async () => {
            const { browser } = await newUser();

            expect(await browser.fails("2fa/disable", { password })).toBe("two_factor_not_enabled");
        });

        it("can be done by trusted code for a user who lost everything", async () => {
            const { id, email } = await enabledUser();

            await authServer.admin.disableTwoFactor(tenantId, id);
            expect((await new Browser(tenantId).login(email)).status).toBe("ok");
        });
    });

    it("is not bypassed by a password reset", async () => {
        const { email } = await enabledUser();
        const browser = new Browser(tenantId);
        await browser.ok("password/forgot", { email });

        expect(
            await browser.ok("password/reset", {
                token: lastEmail("resetPassword", email).token,
                password: "a brand new password",
            })
        ).toEqual({ status: "ok" });
        expect(browser.cookies.size).toBe(0);
        expect((await browser.login(email, "a brand new password")).status).toBe(
            "two_factor_required"
        );
    });
});
