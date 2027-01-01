import { beforeAll, describe, expect, it } from "vitest";
import { migrate } from "@/sequential/db/migration";
import { runInTransaction } from "@/sequential/db/postgres";
import { storeSchema } from "@/sequential/persistence/schema";
import type { DeploymentSchema, Projection } from "@/sequential/types";
import { validateSchema } from "./schema";

const projection = (permissions: unknown): Projection => ({
    name: "valid_perm",
    dataTableName: "valid_perm",
    fields: {
        title: "String",
        owner: { projection: "valid_perm" },
        list: { elementType: { data: { price: "Int" } } },
    },
    upsert: {},
    permissions: permissions as Projection["permissions"],
    logic: () => ({}),
});

const schema = (permissions: unknown): DeploymentSchema => ({
    events: [],
    projections: [projection(permissions)],
});

const withEvent = (permissions: unknown): DeploymentSchema => ({
    events: [
        {
            name: "ValidPerm",
            payloadFields: {},
            permissions: permissions as DeploymentSchema["events"][number]["permissions"],
        },
    ],
    projections: [],
});

const rollbackError = new Error("rollback");

/** validates against the given deployment only, without keeping anything */
async function validate(next: DeploymentSchema, current?: DeploymentSchema) {
    await expect(
        runInTransaction("sequential", async db => {
            await db.query("DELETE FROM deployment;");

            if (current) {
                await storeSchema(db, current, "valid-perm", "");
            }

            await validateSchema(db, next);
            throw rollbackError;
        })
    ).rejects.toBe(rollbackError);
}

describe("validation of permissions", () => {
    beforeAll(migrate);

    it("accepts valid permissions", async () => {
        await validate(
            schema({
                read: [],
                fields: { "list.price": { read: ["b"] }, list: {}, title: { read: ["c"] } },
            })
        );
        await validate(withEvent({ publish: ["a"] }));
        await validate(withEvent({ publish: ["a"], read: ["b"] }));
        await validate(withEvent({ read: [] }));
    });

    it.each([
        [{ write: ["a"] }, "unknown action 'write'"],
        [{ create: ["a"] }, "unknown action 'create'"],
        [{ read: "a" }, "needs a list of scope names for 'read'"],
        [{ read: [""] }, "needs a list of scope names for 'read'"],
        [{ fields: { nope: {} } }, "unknown field 'nope'"],
        [{ fields: { id: {} } }, "unknown field 'id'"],
        [{ fields: { "title.length": {} } }, "unknown field 'title.length'"],
        // the referenced projection has its own permissions
        [{ fields: { "owner.title": {} } }, "unknown field 'owner.title'"],
        [{ fields: { title: { update: ["a"] } } }, "unknown action 'update'"],
        [{ restrict: "title" }, "needs a list of restrictions"],
        [{ restrict: [{ claim: "", matchesField: "title" }] }, "without a valid claim path"],
        [{ restrict: [{ claim: "a..b", matchesField: "title" }] }, "without a valid claim path"],
        [{ restrict: [{ matchesField: "title" }] }, "without a valid claim path"],
        [{ restrict: [{ claim: "a", matchesField: "nope" }] }, "restricted by 'nope'"],
        [{ restrict: [{ claim: "a" }] }, "restricted by 'undefined'"],
        // nested fields and arrays of objects cannot be compared
        [{ restrict: [{ claim: "a", matchesField: "list" }] }, "restricted by 'list'"],
        [{ restrict: [{ claim: "a", matchesField: "list.price" }] }, "restricted by 'list.price'"],
        [{ restrict: [{ claim: "a", matchesField: "title", other: 1 }] }, "unknown option 'other'"],
    ])("rejects %j, also on the first deployment", async (permissions, message) => {
        await expect(
            runInTransaction("sequential", db => validateSchema(db, schema(permissions)))
        ).rejects.toThrow(message);
    });

    it.each([
        [{ invalidate: ["a"] }, "unknown action 'invalidate'"],
        [{ read: "a" }, "needs a list of scope names for 'read'"],
        [{ publish: "a" }, "needs a list of scope names for 'publish'"],
    ])("rejects %j of an event", async (permissions, message) => {
        await expect(
            runInTransaction("sequential", db => validateSchema(db, withEvent(permissions)))
        ).rejects.toThrow(message);
    });

    it("accepts restrictions by claims of scalars, references and the id", async () => {
        await validate(
            schema({
                restrict: [
                    { claim: "a.b", matchesField: "title" },
                    { claim: "owners", matchesField: "owner" },
                    { claim: "id", matchesField: "id" },
                ],
            })
        );
    });

    it("needs no new table if only the permissions change", async () => {
        await validate(schema({ read: ["b"] }), schema({ read: ["a"] }));
    });
});

describe("queries of restricted projections", () => {
    const restrict = [{ claim: "org", matchesField: "title" }];
    const withQuery = (projectionPermissions: object, permissions?: object): DeploymentSchema => ({
        ...schema(projectionPermissions),
        queries: [
            {
                name: "titles",
                projections: ["valid_perm"],
                sql: "SELECT id, title FROM valid_perm;",
                result: { id: "ID", title: "String" },
                permissions,
            } as unknown as NonNullable<DeploymentSchema["queries"]>[number],
        ],
    });
    const rejected = (next: DeploymentSchema) =>
        expect(runInTransaction("sequential", db => validateSchema(db, next))).rejects;

    beforeAll(migrate);

    it.each([
        ["none", { read: ["a"] }],
        ["an empty list", { read: ["a"], restrict: [] }],
        ["unrestricted: false", { read: ["a"], unrestricted: false }],
    ])("are rejected with %s of their own", async (_, permissions) => {
        await rejected(withQuery({ read: ["a"], restrict }, permissions)).toThrow(
            "query 'titles' reads the restricted projection 'valid_perm'"
        );
    });

    it.each([
        ["with their own restrict", { restrict }, { read: ["a"], restrict }],
        ["if they are marked as unrestricted", { restrict }, { read: ["a"], unrestricted: true }],
        // superusers are not restricted
        ["if only superusers can run them", { restrict }, undefined],
        ["if the projection is not restricted", { restrict: [] }, { read: ["a"] }],
    ])("are accepted %s", async (_, projectionPermissions, queryPermissions) => {
        await validate(withQuery(projectionPermissions, queryPermissions));
    });

    it.each([
        [{ read: ["a"], unrestricted: "yes" }, "`unrestricted` has to be true"],
        [{ read: ["a"], unrestricted: true, restrict }, "both `restrict` and `unrestricted`"],
    ])("reject %j", async (permissions, message) => {
        await rejected(withQuery({}, permissions)).toThrow(message);
    });

    it.each([
        [{ read: ["a"], exposedFields: "title" }, "needs a list of fields for `exposedFields`"],
        [{ read: ["a"], exposedFields: ["title"] }, "exposes 'title'"],
        [{ read: ["a"], exposedFields: ["valid_perm.nope"] }, "exposes 'valid_perm.nope'"],
        // has no permissions of its own, so there is nothing to expose
        [{ read: ["a"], exposedFields: ["valid_perm.list"] }, "exposes 'valid_perm.list'"],
    ])("reject the exposed fields of %j", async (permissions, message) => {
        await rejected(withQuery({ fields: { title: { read: ["b"] } } }, permissions)).toThrow(
            message
        );
    });

    it("accept exposed fields which have permissions", async () => {
        await validate(
            withQuery(
                { fields: { title: { read: ["b"] }, "list.price": { read: ["b"] } } },
                { read: ["a"], exposedFields: ["valid_perm.title", "valid_perm.list.price"] }
            )
        );
    });
});
