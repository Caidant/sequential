import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
    authServer,
    Browser,
    emails,
    lastEmail,
    newServer,
    newTenant,
    newTenantId,
    newUser,
    password,
    root,
    sq,
} from "./helpers";

describe("invitations", () => {
    let tenantId: string;
    let owner: Browser;
    let ownerId: string;
    let count = 0;

    beforeAll(async () => {
        ({ tenantId, ownerId } = await newTenant());
        owner = new Browser(tenantId);
        await owner.login();
    });

    afterEach(() => {
        vi.useRealTimers();
        emails.length = 0;
    });

    const invite = async (roles: string[] = ["member"], by = owner) => {
        const email = `invited${++count}@example.com`;
        const { inviteId } = await by.ok("invites", { email, roles });
        return { inviteId: inviteId as string, ...lastEmail("invite", email) };
    };

    it("sends a link which creates the user with the roles, and logs them in", async () => {
        const sent = await invite(["support"]);

        expect(sent.url).toBe(`http://${tenantId}.localhost:3000/invite?token=${sent.token}`);
        expect(sent.invitedBy).toEqual({ id: ownerId, email: "owner@example.com", name: null });

        const browser = new Browser(tenantId);
        expect(await browser.ok("invites/lookup", { token: sent.token })).toEqual({
            email: sent.to,
            roles: ["support"],
            expiresAt: expect.any(String),
        });

        const result = await browser.ok("invites/accept", {
            token: sent.token,
            password,
            name: "Ida",
            fields: { department: "Support" },
        });

        expect(result.session.user).toMatchObject({
            email: sent.to,
            name: "Ida",
            roles: ["support"],
            emailVerified: true,
            department: "Support",
        });
        expect(await sq.getById(tenantId, root, "authInvites", sent.inviteId)).toBeNull();
    });

    it("works without open registration", async () => {
        const server = newServer({ registration: "invite" });
        const sent = await invite();

        const result = await new Browser(tenantId, server).ok("invites/accept", {
            token: sent.token,
            password,
        });
        expect(result.status).toBe("ok");
    });

    it("can be accepted once, also by several requests at once", async () => {
        const sent = await invite();

        const responses = await Promise.all(
            Array.from({ length: 4 }, () =>
                new Browser(tenantId).post("invites/accept", { token: sent.token, password })
            )
        );

        expect(responses.filter(r => r.status === 200)).toHaveLength(1);
        expect(
            await sq.getAll(tenantId, root, "authUsers", { filter: { email: { eq: sent.to } } })
        ).toHaveLength(1);
    });

    it("can be revoked", async () => {
        const sent = await invite();

        await owner.ok("invites/revoke", { inviteId: sent.inviteId });

        const browser = new Browser(tenantId);
        expect(await browser.fails("invites/lookup", { token: sent.token })).toBe("invalid_token");
        expect(await browser.fails("invites/accept", { token: sent.token, password })).toBe(
            "invalid_token"
        );
        expect(await owner.fails("invites/revoke", { inviteId: sent.inviteId })).toBe(
            "invite_not_found"
        );
    });

    it("expires", async () => {
        const sent = await invite();

        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(Date.now() + 8 * 86_400_000);
        expect(
            await new Browser(tenantId).fails("invites/accept", { token: sent.token, password })
        ).toBe("invalid_token");
    });

    it("replaces the earlier invitation of the address", async () => {
        const email = "twice@example.com";
        await owner.ok("invites", { email, roles: ["member"] });
        const first = lastEmail("invite", email);
        await owner.ok("invites", { email, roles: ["support"] });
        const second = lastEmail("invite", email);

        const browser = new Browser(tenantId);
        expect(await browser.fails("invites/accept", { token: first.token, password })).toBe(
            "invalid_token"
        );
        expect((await browser.ok("invites/lookup", { token: second.token })).roles).toEqual([
            "support",
        ]);
    });

    it("is refused for the address of a user", async () => {
        expect(await owner.fails("invites", { email: "owner@example.com", roles: [] })).toBe(
            "email_taken"
        );
    });

    it("cannot be accepted if the address got a user meanwhile", async () => {
        const sent = await invite();
        await authServer.admin.createUser(tenantId, { email: sent.to });

        expect(
            await new Browser(tenantId).fails("invites/accept", { token: sent.token, password })
        ).toBe("invalid_token");
    });

    it("is refused with a role which does not exist", async () => {
        expect(await owner.fails("invites", { email: "a@example.com", roles: ["nope"] })).toBe(
            "role_not_found"
        );
        expect(emails).toEqual([]);
    });

    it("needs the scope to invite", async () => {
        const { browser } = await newUser(tenantId, "plain@example.com", ["member"]);

        expect(await browser.fails("invites", { email: "a@example.com", roles: [] })).toBe(
            "forbidden"
        );
        expect(emails).toEqual([]);
    });

    it("cannot grant scopes the inviter does not have", async () => {
        const { browser } = await newUser(tenantId, "admin@example.com", ["admin"]);

        expect(await browser.fails("invites", { email: "a@example.com", roles: ["owner"] })).toBe(
            "forbidden"
        );
        expect(emails).toEqual([]);
        expect(
            await sq.getAll(tenantId, root, "authInvites", {
                filter: { email: { eq: "a@example.com" } },
            })
        ).toEqual([]);
    });

    it("cannot replace or revoke an invitation with scopes someone does not have", async () => {
        const sent = await invite(["owner"]);
        const { browser } = await newUser(tenantId, "admin2@example.com", ["admin"]);

        expect(await browser.fails("invites", { email: sent.to, roles: [] })).toBe("forbidden");
        expect(await browser.fails("invites/revoke", { inviteId: sent.inviteId })).toBe(
            "forbidden"
        );
        expect(await sq.getById(tenantId, root, "authInvites", sent.inviteId)).not.toBeNull();
    });

    it("is worth nothing once the inviter lost the scopes of it", async () => {
        const inviter = await newUser(tenantId, "demoted@example.com", ["admin"]);
        const sent = await invite(["admin"], inviter.browser);

        await authServer.admin.setRoles(tenantId, inviter.id, ["member"]);

        expect(
            await new Browser(tenantId).fails("invites/accept", { token: sent.token, password })
        ).toBe("invalid_token");
    });

    it("is worth nothing once the inviter was disabled or deleted", async () => {
        const disabled = await newUser(tenantId, "inviter1@example.com", ["admin"]);
        const deleted = await newUser(tenantId, "inviter2@example.com", ["admin"]);
        const first = await invite(["member"], disabled.browser);
        const second = await invite(["member"], deleted.browser);

        await authServer.admin.disableUser(tenantId, disabled.id);
        await authServer.admin.deleteUser(tenantId, deleted.id);

        for (const { token } of [first, second]) {
            expect(await new Browser(tenantId).fails("invites/accept", { token, password })).toBe(
                "invalid_token"
            );
        }
    });

    it("tells the inviter if the email could not be sent", async () => {
        const server = newServer({
            sendEmail: () => {
                throw new Error("smtp is down");
            },
        });
        const browser = new Browser(tenantId, server);
        browser.cookies = new Map(owner.cookies);

        expect(await browser.fails("invites", { email: "unsent@example.com", roles: [] })).toBe(
            "email_failed"
        );
    });

    it("can be created and revoked by trusted code", async () => {
        const { inviteId } = await authServer.admin.invite(tenantId, {
            email: "system@example.com",
            roles: ["owner"],
        });

        const sent = lastEmail("invite", "system@example.com");
        expect(sent.invitedBy).toBeNull();

        await authServer.admin.revokeInvite(tenantId, inviteId);
        expect(
            await new Browser(tenantId).fails("invites/accept", { token: sent.token, password })
        ).toBe("invalid_token");
    });

    describe("admin.createTenant", () => {
        it("creates a tenant which is bootstrapped by an invitation", async () => {
            const fresh = newTenantId();
            expect(await sq.tenantExists(fresh)).toBe(false);

            const result = await authServer.admin.createTenant(fresh, {
                email: "founder@example.com",
            });
            expect(result).toEqual({ inviteId: expect.any(String) });

            const accepted = await new Browser(fresh).ok("invites/accept", {
                token: lastEmail("invite", "founder@example.com").token,
                password,
            });
            expect(accepted.session.user.roles).toEqual(["owner"]);
        });

        it("refuses a tenant which has users", async () => {
            await expect(
                authServer.admin.createTenant(tenantId, { email: "x@example.com", password })
            ).rejects.toMatchObject({ code: "tenant_exists" });
        });

        it("creates one owner if it is called twice at once", async () => {
            const fresh = newTenantId();

            const results = await Promise.allSettled([
                authServer.admin.createTenant(fresh, { email: "a@example.com", password }),
                authServer.admin.createTenant(fresh, { email: "b@example.com", password }),
            ]);

            expect(results.map(r => r.status).sort()).toEqual(["fulfilled", "rejected"]);
            expect(await sq.getAll(fresh, root, "authUsers")).toHaveLength(1);
        });
    });
});
