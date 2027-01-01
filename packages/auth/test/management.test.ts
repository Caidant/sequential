import { beforeAll, describe, expect, it, vi } from "vitest";
import { runInTestDatabase } from "./database";
import {
    authServer,
    Browser,
    emails,
    lastEmail,
    newServer,
    newTenant,
    newUser,
    password,
    root,
    sq,
} from "./helpers";

describe("user management", () => {
    let tenantId: string;
    let ownerId: string;
    let owner: Browser;
    let admin: { id: string; browser: Browser };
    let support: { id: string; browser: Browser };
    let member: { id: string; browser: Browser };

    beforeAll(async () => {
        ({ tenantId, ownerId } = await newTenant());
        owner = new Browser(tenantId);
        await owner.login();
        admin = await newUser(tenantId, "admin@example.com", ["admin"]);
        support = await newUser(tenantId, "support@example.com", ["support"]);
        member = await newUser(tenantId, "member@example.com", ["member"]);
    });

    let count = 0;
    const someone = (roles: string[] = ["member"]) =>
        newUser(tenantId, `someone${++count}@example.com`, roles);

    describe("reading", () => {
        it("lists the users through sequential for who has auth:users:read", async () => {
            const session = (await member.browser.session())!;
            const users = await sq.getAll(tenantId, session.caller, "authUsers");

            expect(users.map(u => u.email)).toContain("owner@example.com");
            expect(JSON.stringify(users)).not.toContain("scrypt");
        });

        it.each(["authCredentials", "authSessions"] as const)(
            "gives nobody %s, not even owners",
            async projection => {
                const session = (await owner.session())!;

                await expect(sq.getAll(tenantId, session.caller, projection)).rejects.toThrow(
                    "not allowed"
                );
            }
        );

        it("shows invitations only with auth:users:invite", async () => {
            await expect(
                sq.getAll(tenantId, (await member.browser.session())!.caller, "authInvites")
            ).rejects.toThrow("not allowed");
            await expect(
                sq.getAll(tenantId, (await admin.browser.session())!.caller, "authInvites")
            ).resolves.toBeDefined();
        });

        it("lets nobody publish the events of the auth, not even owners", async () => {
            const session = (await owner.session())!;

            await expect(
                sq.publishEvent(tenantId, session.caller, {
                    name: "AuthUserRolesChanged",
                    payloadFields: { userId: member.id, roles: ["owner"] },
                })
            ).rejects.toThrow("not allowed");
        });
    });

    describe("roles of users", () => {
        it("are changed by who has auth:users:update", async () => {
            const target = await someone();

            const result = await admin.browser.ok("users/roles", {
                userId: target.id,
                roles: ["support"],
            });

            expect(result.user.roles).toEqual(["support"]);
        });

        it("cannot be changed without the scope", async () => {
            const target = await someone();

            expect(
                await member.browser.fails("users/roles", { userId: target.id, roles: [] })
            ).toBe("forbidden");
        });

        it("cannot grant scopes the actor does not have", async () => {
            const target = await someone([]);

            expect(
                await admin.browser.fails("users/roles", { userId: target.id, roles: ["owner"] })
            ).toBe("forbidden");
            // member has todos:write, support does not
            expect(
                await support.browser.fails("users/roles", { userId: target.id, roles: ["member"] })
            ).toBe("forbidden");
            expect((await authServer.admin.getUser(tenantId, target.id))?.roles).toEqual([]);
        });

        it("cannot be used to escalate oneself", async () => {
            expect(
                await admin.browser.fails("users/roles", { userId: admin.id, roles: ["owner"] })
            ).toBe("forbidden");
            expect(
                await support.browser.fails("users/roles", { userId: support.id, roles: ["admin"] })
            ).toBe("forbidden");
        });

        it("cannot be taken from someone who has scopes the actor lacks", async () => {
            expect(
                await support.browser.fails("users/roles", { userId: admin.id, roles: [] })
            ).toBe("forbidden");
            expect(await admin.browser.fails("users/roles", { userId: ownerId, roles: [] })).toBe(
                "forbidden"
            );
        });

        it("have to exist", async () => {
            const target = await someone();

            expect(await owner.fails("users/roles", { userId: target.id, roles: ["nope"] })).toBe(
                "role_not_found"
            );
        });

        it("of a user who does not exist cannot be set", async () => {
            expect(
                await owner.fails("users/roles", {
                    userId: "00000000-0000-4000-8000-000000000000",
                    roles: [],
                })
            ).toBe("user_not_found");
        });

        it("are checked against the scopes the actor has now, not the ones of their token", async () => {
            const actor = await someone(["admin"]);
            const target = await someone();
            await authServer.admin.setRoles(tenantId, actor.id, ["member"]);

            expect(await actor.browser.fails("users/roles", { userId: target.id, roles: [] })).toBe(
                "forbidden"
            );
        });
    });

    describe("other users", () => {
        it.each(["users/disable", "users/enable", "users/delete", "users/update"])(
            "%s needs a scope",
            async path => {
                const target = await someone();

                expect(await member.browser.fails(path, { userId: target.id })).toBe("forbidden");
            }
        );

        it.each(["users/disable", "users/enable", "users/delete", "users/update"])(
            "%s does not work on someone who has scopes the actor lacks",
            async path => {
                expect(await admin.browser.fails(path, { userId: ownerId, name: "Pwned" })).toBe(
                    "forbidden"
                );
            }
        );

        it("deleting needs its own scope", async () => {
            const target = await someone([]);

            expect(await support.browser.fails("users/delete", { userId: target.id })).toBe(
                "forbidden"
            );
        });

        it("disables and enables", async () => {
            const target = await someone();

            await admin.browser.ok("users/disable", { userId: target.id });
            expect((await authServer.admin.getUser(tenantId, target.id))?.disabled).toBe(true);
            expect(await target.browser.session()).toBeNull();

            await admin.browser.ok("users/enable", { userId: target.id });
            expect((await authServer.admin.getUser(tenantId, target.id))?.disabled).toBe(false);
        });

        it("updates name and fields, also the ones of admins", async () => {
            const target = await someone();

            const result = await admin.browser.ok("users/update", {
                userId: target.id,
                name: "Renamed",
                fields: { costCenter: "cc9", seats: 2 },
            });

            expect(result.user).toMatchObject({ name: "Renamed", costCenter: "cc9", seats: 2 });
            expect(
                await sq.getAll(tenantId, root, "authUsers", {
                    filter: { costCenter: { eq: "cc9" } },
                })
            ).toHaveLength(1);
        });

        it("rejects ids which are none", async () => {
            expect(await admin.browser.fails("users/disable", { userId: "../x" })).toBe(
                "invalid_request"
            );
        });
    });

    describe("the last owner", () => {
        it.each([
            ["be demoted", (t: string, id: string) => authServer.admin.setRoles(t, id, ["admin"])],
            ["be disabled", (t: string, id: string) => authServer.admin.disableUser(t, id)],
            ["be deleted", (t: string, id: string) => authServer.admin.deleteUser(t, id)],
        ])("cannot %s", async (_, action) => {
            const fresh = await newTenant();

            await expect(action(fresh.tenantId, fresh.ownerId)).rejects.toMatchObject({
                code: "last_owner",
            });
            expect(await authServer.admin.getUser(fresh.tenantId, fresh.ownerId)).toMatchObject({
                roles: ["owner"],
                disabled: false,
            });
        });

        it("cannot do it to themselves over the API", async () => {
            expect(await owner.fails("users/roles", { userId: ownerId, roles: [] })).toBe(
                "last_owner"
            );
            expect(await owner.fails("users/disable", { userId: ownerId })).toBe("last_owner");
            expect(await owner.fails("users/delete", { userId: ownerId })).toBe("last_owner");
        });

        it("is another owner who is not disabled", async () => {
            const fresh = await newTenant();
            const second = await newUser(fresh.tenantId, "second@example.com", ["owner"]);
            await authServer.admin.disableUser(fresh.tenantId, second.id);

            await expect(
                authServer.admin.disableUser(fresh.tenantId, fresh.ownerId)
            ).rejects.toMatchObject({ code: "last_owner" });

            await authServer.admin.enableUser(fresh.tenantId, second.id);
            await authServer.admin.disableUser(fresh.tenantId, fresh.ownerId);
        });

        it("can keep their role while other roles change", async () => {
            const fresh = await newTenant();

            const user = await authServer.admin.setRoles(fresh.tenantId, fresh.ownerId, [
                "owner",
                "support",
            ]);
            expect(user.roles).toEqual(["owner", "support"]);
        });

        it("stays if all owners demote, disable and delete each other at once", async () => {
            const fresh = await newTenant();
            const others = await Promise.all(
                [1, 2, 3].map(n =>
                    authServer.admin.createUser(fresh.tenantId, {
                        email: `owner${n}@example.com`,
                        roles: ["owner"],
                    })
                )
            );
            const ids = [fresh.ownerId, ...others.map(u => u.id)];

            const results = await Promise.allSettled([
                authServer.admin.setRoles(fresh.tenantId, ids[0]!, []),
                authServer.admin.disableUser(fresh.tenantId, ids[1]!),
                authServer.admin.deleteUser(fresh.tenantId, ids[2]!),
                authServer.admin.setRoles(fresh.tenantId, ids[3]!, ["member"]),
            ]);

            const failed = results.filter(r => r.status === "rejected");
            expect(failed).toHaveLength(1);
            expect(failed[0]!.reason).toMatchObject({ code: "last_owner" });
            expect(
                await sq.getAll(fresh.tenantId, root, "authUsers", {
                    filter: { roles: { contains: ["owner"] }, disabled: { eq: false } },
                })
            ).toHaveLength(1);
        });
    });

    describe("runtime roles", () => {
        const create = async (name: string, scopes: string[], by = owner) =>
            (await by.ok("roles", { name, scopes })).role as { id: string };

        it("are created from assignable scopes and can be assigned", async () => {
            const role = await create("Editors", ["todos:write", "todos:read"]);
            expect(role).toEqual({
                id: expect.any(String),
                name: "Editors",
                scopes: ["todos:read", "todos:write"],
                builtIn: false,
            });

            const target = await someone([]);
            await owner.ok("users/roles", { userId: target.id, roles: [role.id] });

            expect((await target.browser.ok("refresh")).session.scopes).toEqual([
                "todos:read",
                "todos:write",
            ]);
        });

        it("are listed together with the roles of the code", async () => {
            const body = (await (await owner.get("roles")).json()) as any;

            expect(body.roles.filter((r: any) => r.builtIn).map((r: any) => r.id)).toEqual([
                "owner",
                "admin",
                "member",
                "support",
            ]);
            expect(body.assignableScopes).toContain("todos:read");
            expect(body.assignableScopes).not.toContain("billing:manage");
            expect(body.assignableScopes).not.toContain("auth:owner");
        });

        it("are not listed for members", async () => {
            expect((await member.browser.get("roles")).status).toBe(403);
        });

        it.each([["billing:manage"], ["auth:owner"], ["made:up"]])(
            "cannot have the scope %s, not even from owners",
            async scope => {
                expect(await owner.fails("roles", { name: `r ${scope}`, scopes: [scope] })).toBe(
                    "scope_not_assignable"
                );
            }
        );

        it("need auth:roles:manage", async () => {
            expect(await support.browser.fails("roles", { name: "x", scopes: [] })).toBe(
                "forbidden"
            );
        });

        it("cannot be created with scopes the creator lacks", async () => {
            const manager = await create("Role managers", ["auth:roles:manage", "todos:read"]);
            const actor = await someone([manager.id]);

            expect(
                await actor.browser.fails("roles", { name: "more", scopes: ["todos:write"] })
            ).toBe("forbidden");
            await actor.browser.ok("roles", { name: "same", scopes: ["todos:read"] });
        });

        it("cannot be widened beyond the scopes of who edits them", async () => {
            const manager = await create("Role editors", ["auth:roles:manage", "todos:read"]);
            const actor = await someone([manager.id]);

            expect(
                await actor.browser.fails("roles/update", {
                    id: manager.id,
                    scopes: ["auth:roles:manage", "todos:read", "auth:users:delete"],
                })
            ).toBe("forbidden");
            expect((await actor.browser.ok("refresh")).session.scopes).toEqual([
                "auth:roles:manage",
                "todos:read",
            ]);
        });

        it("cannot be edited or deleted by who lacks scopes of them", async () => {
            const powerful = await create("Powerful", ["auth:users:delete"]);
            const manager = await create("Role admins", ["auth:roles:manage"]);
            const actor = await someone([manager.id]);

            expect(await actor.browser.fails("roles/update", { id: powerful.id, scopes: [] })).toBe(
                "forbidden"
            );
            expect(await actor.browser.fails("roles/delete", { id: powerful.id })).toBe(
                "forbidden"
            );
        });

        it.each(["owner", "Admin", "MEMBER", "support"])(
            "cannot shadow the role '%s' of the code",
            async name => {
                expect(await owner.fails("roles", { name, scopes: [] })).toBe("role_name_taken");
            }
        );

        it("have unique names, also when renamed and when created at once", async () => {
            const role = await create("Unique", []);
            const other = await create("Other", []);

            expect(await owner.fails("roles/update", { id: other.id, name: "unique" })).toBe(
                "role_name_taken"
            );
            await owner.ok("roles/update", { id: role.id, name: "UNIQUE" });

            const responses = await Promise.all(
                Array.from({ length: 4 }, () => owner.post("roles", { name: "Race", scopes: [] }))
            );
            expect(responses.filter(r => r.status === 200)).toHaveLength(1);
        });

        it.each(["roles/update", "roles/delete"])(
            "%s refuses the roles of the code",
            async path => {
                expect(await owner.fails(path, { id: "admin" })).toBe("forbidden");
            }
        );

        it("take their scopes with them when they are deleted", async () => {
            const role = await create("Temporary", ["todos:read"]);
            const target = await someone([role.id]);

            await owner.ok("roles/delete", { id: role.id });

            expect((await target.browser.ok("refresh")).session.scopes).toEqual([]);
            // and can be left out or sent along when the roles of the user are saved
            const saved = await owner.ok("users/roles", {
                userId: target.id,
                roles: [role.id, "member"],
            });
            expect(saved.user.roles).toEqual(["member"]);
        });

        it("lose a scope which the app does not mark as assignable anymore", async () => {
            const id = "00000000-0000-4000-8000-000000000001";
            await sq.publishEvent(tenantId, root, {
                name: "AuthRoleSaved",
                payloadFields: {
                    roleId: id,
                    name: "Old",
                    scopes: ["billing:manage", "todos:read"],
                },
            });
            const target = await someone([id]);

            expect((await target.browser.session())?.scopes).toEqual(["todos:read"]);
        });
    });

    describe("deleting a user", () => {
        const personal = [
            "vera.vanish@example.com",
            "vera.moved@example.com",
            "Vera Vanish",
            "Secret Department",
            "Secret Cost Center",
            "Vera's Laptop",
        ];

        const everything = async (tenant: string) => {
            const tables = await runInTestDatabase(
                `s_${tenant}`,
                "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public';"
            );
            let dump = "";

            for (const { table_name } of tables) {
                dump += JSON.stringify(
                    await runInTestDatabase(`s_${tenant}`, `SELECT * FROM "${String(table_name)}";`)
                );
            }

            return dump;
        };

        it("removes their personal data from the event log and all tables", async () => {
            const fresh = await newTenant();
            const tenant = fresh.tenantId;

            // everything which can happen to a user
            const root = new Browser(tenant);
            await root.login();
            await root.ok("invites", { email: personal[0], roles: ["member"] });
            const invitation = lastEmail("invite", personal[0]);
            const browser = new Browser(tenant);
            browser.userAgent = "Vera's Laptop";
            const accepted = await browser.ok("invites/accept", {
                token: invitation.token,
                password,
                name: "Vera Vanish",
                fields: { department: "Secret Department" },
            });
            const userId = accepted.session.user.id as string;

            await authServer.admin.updateUser(tenant, userId, {
                fields: { costCenter: "Secret Cost Center" },
            });
            await browser.ok("email/change", { email: personal[1], password });
            await browser.ok("email/confirm", {
                token: lastEmail("changeEmail", personal[1]).token,
            });
            await browser.ok("password/change", {
                currentPassword: password,
                password: "another password",
            });
            await browser.ok("2fa/setup", { password: "another password" });

            const credentials = (await sq.getById(
                tenant,
                { superuser: true },
                "authCredentials",
                userId
            ))!;
            const secrets = [credentials.passwordHash!, credentials.totpPendingSecret!];
            const before = await everything(tenant);

            for (const value of [...personal.slice(1), ...secrets]) {
                expect(before).toContain(value.replace(/'/g, "'"));
            }

            await root.ok("users/delete", { userId });

            const after = await everything(tenant);
            for (const value of [...personal, ...secrets]) {
                expect(after).not.toContain(value);
            }

            // and nothing of anybody else
            expect(await authServer.admin.getUser(tenant, fresh.ownerId)).toMatchObject({
                email: "owner@example.com",
            });
            expect((await new Browser(tenant).login()).status).toBe("ok");
        });

        it("removes the address from invitations which are still open", async () => {
            const fresh = await newTenant();
            const tenant = fresh.tenantId;
            await authServer.admin.invite(tenant, { email: "open@example.com", roles: [] });
            const user = await authServer.admin.createUser(tenant, { email: "open@example.com" });

            await authServer.admin.deleteUser(tenant, user.id);

            expect(await everything(tenant)).not.toContain("open@example.com");
        });

        it("removes the address of an invitation which is revoked", async () => {
            const fresh = await newTenant();
            const { inviteId } = await authServer.admin.invite(fresh.tenantId, {
                email: "revoked@example.com",
                roles: [],
            });

            await authServer.admin.revokeInvite(fresh.tenantId, inviteId);

            expect(await everything(fresh.tenantId)).not.toContain("revoked@example.com");
        });

        it("can be done again if removing the personal data failed", async () => {
            const fresh = await newTenant();
            const tenant = fresh.tenantId;
            const user = await authServer.admin.createUser(tenant, {
                email: "retry@example.com",
                name: "Rita Retry",
            });

            let fail = true;
            const onError = vi.fn();
            const flaky = newServer({ onError });
            const invalidate = vi.spyOn(sq, "invalidate").mockImplementationOnce(async () => {
                fail = false;
                throw new Error("the database is away");
            });

            try {
                await expect(flaky.admin.deleteUser(tenant, user.id)).rejects.toThrow(
                    "the database is away"
                );
                expect(fail).toBe(false);
                expect(onError).toHaveBeenCalled();
                expect(await everything(tenant)).toContain("Rita Retry");

                await flaky.admin.deleteUser(tenant, user.id);
                expect(await everything(tenant)).not.toContain("Rita Retry");
            } finally {
                invalidate.mockRestore();
            }
        });

        it("frees the address for a new user", async () => {
            const target = await someone();
            const { email } = (await authServer.admin.getUser(tenantId, target.id))!;

            await owner.ok("users/delete", { userId: target.id });

            const again = await authServer.admin.createUser(tenantId, { email });
            expect(again.id).not.toBe(target.id);
            emails.length = 0;
        });
    });

    describe("trusted code", () => {
        it("cannot create a second user with an address, also at once", async () => {
            const results = await Promise.allSettled(
                Array.from({ length: 5 }, () =>
                    authServer.admin.createUser(tenantId, { email: "Same@example.com" })
                )
            );

            expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
            for (const result of results) {
                if (result.status === "rejected") {
                    expect(result.reason).toMatchObject({ code: "email_taken" });
                }
            }
        });

        it.each([
            ["createUser", () => authServer.admin.createUser("unknowntenant", { email: "a@b.c" })],
            ["getUser", () => authServer.admin.getUser("unknowntenant", "x")],
            [
                "invite",
                () => authServer.admin.invite("unknowntenant", { email: "a@b.c", roles: [] }),
            ],
        ])("%s does not create a tenant", async (_, action) => {
            await expect(action()).rejects.toMatchObject({ code: "unknown_tenant" });
            expect(await sq.tenantExists("unknowntenant")).toBe(false);
        });

        it("finds users by their address", async () => {
            expect(
                (await authServer.admin.getUserByEmail(tenantId, " Owner@Example.com "))?.id
            ).toBe(ownerId);
            expect(
                await authServer.admin.getUserByEmail(tenantId, "nobody@example.com")
            ).toBeNull();
        });
    });
});
