import { describe, expectTypeOf, it } from "vitest";
import { defineAuth, type User } from "@/index";
import { auth, sq } from "./test/app/sequential";

type Types = NonNullable<typeof auth.$types>;
const root = { superuser: true } as const;

describe("types", () => {
    it("can define auth without any options", () => {
        expectTypeOf(defineAuth().roles).not.toBeAny();
    });

    it("keeps the types of sequential with the spread events and projections", () => {
        const check = async () => {
            const todo = await sq.getById("t", root, "todos", "1", { include: "assignee" });
            expectTypeOf(todo!.title).toEqualTypeOf<string>();
            expectTypeOf(todo!.assignee.department).toEqualTypeOf<string | null>();
            expectTypeOf(todo!.assignee.seats).toEqualTypeOf<number>();
            expectTypeOf(todo!.assignee.email).toEqualTypeOf<string>();

            const flat = await sq.getById("t", root, "todos", "1");
            expectTypeOf(flat!.assignee).toEqualTypeOf<string>();

            const users = await sq.getAll("t", root, "authUsers", {
                filter: { costCenter: { eq: "x" }, disabled: { eq: false } },
                sort: [{ field: "createdAt" }],
            });
            expectTypeOf(users[0]!.costCenter).toEqualTypeOf<string | null>();
            expectTypeOf(users[0]!.roles).toEqualTypeOf<string[]>();

            await sq.getAll("t", root, "authUsers", {
                // @ts-expect-error department is not indexed
                filter: { department: { eq: "x" } },
            });
            // @ts-expect-error there is no such projection
            await sq.getAll("t", root, "nope");

            await sq.publishEvent("t", root, {
                name: "TodoCreated",
                payloadFields: { todoId: "1", title: "a", assigneeId: "u" },
            });
            await sq.publishEvent("t", root, {
                name: "TodoCreated",
                // @ts-expect-error the payload of the app's event is still checked
                payloadFields: { todoId: "1", title: 1, assigneeId: "u" },
            });
        };

        expectTypeOf(check).toBeFunction();
    });

    it("types users, scopes and roles of the definition", () => {
        const check = async () => {
            const server = auth.server(sq, {} as never);
            const session = await server.getSession(new Headers());
            expectTypeOf(session!.user).toEqualTypeOf<User<Types>>();
            expectTypeOf(session!.user.department).toEqualTypeOf<string | null>();
            expectTypeOf(session!.scopes[0]!).toEqualTypeOf<
                | "todos:read"
                | "todos:write"
                | "billing:manage"
                | "auth:users:read"
                | "auth:users:invite"
                | "auth:users:update"
                | "auth:users:delete"
                | "auth:roles:read"
                | "auth:roles:manage"
                | "auth:owner"
            >();

            await sq.getAll(session!.tenantId, session!.caller, "todos");
            await server.admin.createUser("t", {
                email: "a@b.c",
                fields: { seats: 3, costCenter: "a" },
            });
            await server.admin.createUser("t", {
                email: "a@b.c",
                // @ts-expect-error seats is a number
                fields: { seats: "3" },
            });
            await server.call(
                "POST profile",
                { fields: { department: "x" } },
                { headers: new Headers() }
            );
            await server.call(
                "POST profile",
                // @ts-expect-error only admins set the cost center
                { fields: { costCenter: "x" } },
                { headers: new Headers() }
            );
            const roles = await server.call("GET roles", undefined, { headers: new Headers() });
            expectTypeOf(roles.data.roles[0]!.builtIn).toEqualTypeOf<boolean>();
        };

        expectTypeOf(check).toBeFunction();
    });

    it("only allows declared scopes in roles", () => {
        const check = async () => {
            const { defineAuth } = await import("@/index");
            defineAuth({
                scopes: { a: {} },
                // @ts-expect-error "b" is not a scope
                roles: { member: { scopes: ["b"] } },
            });
        };

        expectTypeOf(check).toBeFunction();
    });
});
