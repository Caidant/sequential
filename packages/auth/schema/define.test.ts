import { describe, expect, it } from "vitest";
import { defineAuth } from "@/index";

type Fields = NonNullable<Parameters<typeof defineAuth>[0]>["userFields"];

const tableOf = (userFields: Fields) =>
    defineAuth({ userFields }).projections.find(p => p.name === "authUsers")!.dataTableName;

describe("defineAuth", () => {
    describe("scopes and roles", () => {
        it("has owner, admin and member without any configuration", () => {
            const { roles, scopes } = defineAuth({});

            expect(roles.owner).toEqual(scopes);
            expect(roles.admin).toEqual(scopes.filter(scope => scope !== "auth:owner"));
            expect(roles.member).toEqual([]);
        });

        it("gives owners and admins the scopes of the app", () => {
            const { roles } = defineAuth({ scopes: { "todos:read": {} } });

            expect(roles.owner).toContain("todos:read");
            expect(roles.admin).toContain("todos:read");
        });

        it("lets the app replace admin and member", () => {
            const { roles } = defineAuth({
                roles: { admin: { scopes: ["auth:users:read"] } },
            });

            expect(roles.admin).toEqual(["auth:users:read"]);
        });

        it("reserves the prefix auth: for the scopes of the package", () => {
            expect(() => defineAuth({ scopes: { "auth:mine": {} } })).toThrow("reserved");
        });

        it("does not let owner be changed", () => {
            expect(() => defineAuth({ roles: { owner: { scopes: [] } } })).toThrow(
                "cannot be changed"
            );
        });

        it("gives auth:owner to no other role", () => {
            expect(() => defineAuth({ roles: { boss: { scopes: ["auth:owner"] } } })).toThrow(
                "only owners"
            );
        });

        it("rejects roles with scopes which don't exist", () => {
            expect(() => defineAuth({ roles: { x: { scopes: ["nope"] } } } as never)).toThrow(
                "unknown scope 'nope'"
            );
        });
    });

    describe("user fields", () => {
        it.each(["email", "Email", "id", "roles", "user", "order", "with space", "1st", "a-b"])(
            "rejects the name '%s'",
            name => {
                expect(() => defineAuth({ userFields: { [name]: "String" } })).toThrow(name);
            }
        );

        it("rejects two names which are one column", () => {
            expect(() => defineAuth({ userFields: { team: "String", Team: "String" } })).toThrow(
                "name of another field"
            );
        });

        it("rejects types which are not supported", () => {
            expect(() => defineAuth({ userFields: { born: "Date" as "String" } })).toThrow(
                "unsupported type"
            );
        });

        it("adds them to the users projection", () => {
            const users = defineAuth({
                userFields: { team: { type: "String|Null", index: true } },
            }).projections.find(p => p.name === "authUsers")!;

            expect(users.fields).toHaveProperty("team");
            expect(users.index).toContain("team");
        });
    });

    describe("the table of the users", () => {
        it("has a fixed name without custom fields", () => {
            expect(tableOf({})).toBe("auth_users_v1");
            expect(tableOf(undefined)).toBe("auth_users_v1");
        });

        it("keeps its name for the same fields, in any order", () => {
            expect(tableOf({ a: "String", b: "Int" })).toBe(tableOf({ b: "Int", a: "String" }));
            expect(tableOf({ a: "String" })).toBe(tableOf({ a: { type: "String" } }));
        });

        it.each<[string, Fields]>([
            ["a field is added", { a: "String", b: "Int" }],
            ["a type changes", { a: "Int" }],
            ["a field gets nullable", { a: "String|Null" }],
            ["a field gets an index", { a: { type: "String", index: true } }],
            ["a field is renamed", { c: "String" }],
        ])("changes when %s, so that the table is built again", (_, fields) => {
            expect(tableOf(fields)).not.toBe(tableOf({ a: "String" }));
            expect(tableOf(fields)).toMatch(/^auth_users_v1_[0-9a-f]+$/);
        });

        it("does not change with who may write a field", () => {
            expect(tableOf({ a: { type: "String", writableBy: "admin" } })).toBe(
                tableOf({ a: "String" })
            );
        });
    });

    it("gives nobody the right to publish the events", () => {
        for (const event of defineAuth({}).events) {
            expect(event, event.name).not.toHaveProperty("permissions.publish.0");
        }
    });

    it("gives nobody the right to read credentials and sessions", () => {
        const { projections } = defineAuth({});

        for (const name of ["authCredentials", "authSessions"]) {
            expect(projections.find(p => p.name === name)).not.toHaveProperty("permissions.read.0");
        }
    });
});
