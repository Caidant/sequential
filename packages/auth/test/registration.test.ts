import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { runInTestDatabase } from "./database";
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

const eventCount = async (tenantId: string) =>
    Number(
        (await runInTestDatabase(`s_${tenantId}`, "SELECT COUNT(*) AS count FROM event;"))[0]!.count
    );

describe("registration", () => {
    let tenantId: string;

    beforeAll(async () => {
        ({ tenantId } = await newTenant());
    });

    afterEach(() => {
        vi.useRealTimers();
        emails.length = 0;
    });

    const register = async (email: string, body: object = {}) => {
        await new Browser(tenantId).ok("register", { email, ...body });
        return lastEmail("verifyEmail", email.trim().toLowerCase());
    };

    it("creates the user when the link of the email is confirmed, and logs them in", async () => {
        const before = await eventCount(tenantId);
        const email = await register(" New@Example.com ", {
            name: "Nina",
            fields: { department: "Sales", seats: 3 },
        });

        // nothing is stored for someone who has not opened the link
        expect(await eventCount(tenantId)).toBe(before);
        expect(await authServer.admin.getUserByEmail(tenantId, "new@example.com")).toBeNull();
        expect(email.url).toBe(
            `http://${tenantId}.localhost:3000/register/confirm?token=${email.token}`
        );

        const browser = new Browser(tenantId);
        const result = await browser.ok("register/confirm", {
            token: email.token,
            password,
        });

        expect(result.status).toBe("ok");
        expect(result.session.user).toEqual({
            id: expect.any(String),
            email: "new@example.com",
            name: "Nina",
            roles: ["member"],
            disabled: false,
            emailVerified: true,
            twoFactorEnabled: false,
            createdAt: expect.any(String),
            department: "Sales",
            seats: 3,
            costCenter: null,
        });
        expect((await browser.session())?.user.email).toBe("new@example.com");
        expect((await new Browser(tenantId).login("new@example.com")).status).toBe("ok");
    });

    it("does not reveal whether the email has a user, and tells its owner instead", async () => {
        const browser = new Browser(tenantId);
        const taken = await browser.post("register", { email: "owner@example.com", password });
        const free = await browser.post("register", { email: "free@example.com", password });

        expect(taken.status).toBe(free.status);
        expect(await taken.json()).toEqual(await free.json());
        expect(lastEmail("accountExists", "owner@example.com").url).toBe(
            `http://${tenantId}.localhost:3000/login`
        );
        expect(emails.some(e => e.type === "verifyEmail" && e.to === "owner@example.com")).toBe(
            false
        );
    });

    it("sends nothing to the address of a disabled user", async () => {
        const user = await authServer.admin.createUser(tenantId, { email: "off@example.com" });
        await authServer.admin.disableUser(tenantId, user.id);

        await new Browser(tenantId).ok("register", { email: "off@example.com", password });
        expect(emails).toEqual([]);
    });

    it("answers the same if the email cannot be sent", async () => {
        const onError = vi.fn();
        const server = newServer({
            onError,
            sendEmail: () => {
                throw new Error("smtp is down");
            },
        });

        expect(
            await new Browser(tenantId, server).ok("register", { email: "x@example.com", password })
        ).toEqual({ status: "ok" });
        expect(onError).toHaveBeenCalledOnce();
    });

    it("takes at least the configured time, also if nothing has to be done", async () => {
        const server = newServer({ minResponseMs: 400 });
        const start = Date.now();
        await new Browser(tenantId, server).ok("password/forgot", { email: "nobody@example.com" });

        expect(Date.now() - start).toBeGreaterThanOrEqual(395);
    });

    it("uses a link only once, also after its user was deleted", async () => {
        const { token } = await register("once@example.com");
        const result = await new Browser(tenantId).ok("register/confirm", { token, password });

        expect(await new Browser(tenantId).fails("register/confirm", { token, password })).toBe(
            "invalid_token"
        );

        await authServer.admin.deleteUser(tenantId, result.session.user.id);
        expect(await new Browser(tenantId).fails("register/confirm", { token, password })).toBe(
            "invalid_token"
        );
    });

    it("rejects an expired link", async () => {
        const { token } = await register("late@example.com");

        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(Date.now() + 25 * 3600_000);
        expect(await new Browser(tenantId).fails("register/confirm", { token, password })).toBe(
            "invalid_token"
        );
    });

    it("rejects a manipulated link", async () => {
        const { token } = await register("tamper@example.com");

        expect(
            await new Browser(tenantId).fails("register/confirm", {
                password,
                token: token.slice(0, -4) + (token.endsWith("AAAA") ? "BBBB" : "AAAA"),
            })
        ).toBe("invalid_token");
    });

    it("does not show the password hash or the address in the link", async () => {
        const { token } = await register("secret@example.com");
        const parts = token.split(".");

        expect(parts).toHaveLength(5);
        const readable = parts.map(part => Buffer.from(part, "base64url").toString()).join();
        expect(readable).not.toContain("secret@example.com");
        expect(readable).not.toContain("scrypt");
    });

    it("creates one user if two links for the same address are confirmed at once", async () => {
        const first = await register("race@example.com");
        const second = await register("race@example.com");

        const responses = await Promise.all(
            [first, second, first, second].map(({ token }) =>
                new Browser(tenantId).post("register/confirm", { token, password })
            )
        );

        expect(responses.filter(r => r.status === 200)).toHaveLength(1);
        expect(
            await sq.getAll(tenantId, root, "authUsers", {
                filter: { email: { eq: "race@example.com" } },
            })
        ).toHaveLength(1);
    });

    it("validates the input before anything is sent", async () => {
        const browser = new Browser(tenantId);
        const cases: [object, string][] = [
            [{ email: "not an address", password }, "invalid_request"],
            [{}, "invalid_request"],
            [{ email: "a@example.com", password, name: 5 }, "invalid_request"],
            [{ email: "a@example.com", password, fields: { seats: "3" } }, "invalid_request"],
            [{ email: "a@example.com", password, fields: { seats: null } }, "invalid_request"],
            [{ email: "a@example.com", password, fields: { unknown: 1 } }, "invalid_request"],
            [{ email: "a@example.com", password, fields: { costCenter: "1" } }, "forbidden"],
        ];

        for (const [body, code] of cases) {
            expect(await browser.fails("register", body), JSON.stringify(body)).toBe(code);
        }
        expect(emails).toEqual([]);
    });

    it.each(["short", "x".repeat(600), undefined])(
        "needs an acceptable password to confirm, and keeps the link usable without one (%s)",
        async given => {
            const { token } = await register(`weak-${String(given).length}@example.com`);
            const browser = new Browser(tenantId);

            expect(await browser.fails("register/confirm", { token, password: given })).toBe(
                given === undefined ? "invalid_request" : "weak_password"
            );
            await browser.ok("register/confirm", { token, password });
        }
    );

    it("takes no password before the address is confirmed: whoever registered first has none", async () => {
        const attacker = new Browser(tenantId);
        await attacker.ok("register", { email: "prey@example.com", password: "attacker password" });
        const { token } = lastEmail("verifyEmail", "prey@example.com");

        await new Browser(tenantId).ok("register/confirm", { token, password });

        expect(
            await attacker.fails("login", {
                email: "prey@example.com",
                password: "attacker password",
            })
        ).toBe("invalid_credentials");
        expect((await new Browser(tenantId).login("prey@example.com")).status).toBe("ok");
    });

    it("cannot set roles", async () => {
        const { token } = await register("climber@example.com", { roles: ["owner"] });
        const result = await new Browser(tenantId).ok("register/confirm", { token, password });

        expect(result.session.user.roles).toEqual(["member"]);
    });

    it("is closed by default", async () => {
        const server = newServer({ registration: undefined as never });
        const browser = new Browser(tenantId, server);

        expect(await browser.fails("register", { email: "a@example.com", password })).toBe(
            "registration_closed"
        );

        // also for links which were sent while it was open
        const { token } = await register("before@example.com");
        expect(await browser.fails("register/confirm", { token, password })).toBe(
            "registration_closed"
        );
    });

    it("gives the configured default roles", async () => {
        const server = newServer({ defaultRoles: ["support"] });
        const browser = new Browser(tenantId, server);
        await browser.ok("register", { email: "support@example.com", password });
        const result = await browser.ok("register/confirm", {
            token: lastEmail("verifyEmail").token,
            password,
        });

        expect(result.session.user.roles).toEqual(["support"]);
    });
});
