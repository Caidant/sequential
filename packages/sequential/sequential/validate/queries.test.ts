import { beforeAll, describe, expect, it } from "vitest";
import { migrate } from "@/sequential/db/migration";
import { runInTransaction } from "@/sequential/db/postgres";
import type { DeploymentSchema, Projection, Query } from "@/sequential/types";
import { ensureValidPermissions } from "./permissions";
import { ensureValidQueries } from "./queries";
import { validateSchema } from "./schema";

const projection: Projection = {
    name: "valid_query",
    dataTableName: "valid_query",
    fields: { title: "String" },
    upsert: {},
    logic: () => ({}),
};

const query = (options: object = {}) =>
    ({
        name: "q",
        projections: ["valid_query"],
        sql: "SELECT id FROM valid_query WHERE title = $title;",
        params: { title: "String" },
        ...options,
    }) as Query;

const schema = (...queries: Query[]): DeploymentSchema => ({
    events: [],
    projections: [projection],
    queries,
});

describe("validation of queries", () => {
    it("accepts valid queries, also without any", () => {
        ensureValidQueries({ events: [], projections: [] });
        ensureValidQueries(
            schema(
                query({ result: { id: "ID", count: "Int|Null" }, permissions: { read: ["a"] } }),
                query({ name: "other", sql: "SELECT id FROM valid_query;", params: undefined })
            )
        );
        ensureValidPermissions(schema(query({ permissions: { read: ["a"] } })));
    });

    it.each([
        [query({ name: "" }), "needs a name"],
        [query({ projections: [] }), "needs a list of the projections"],
        [query({ projections: ["unknown"] }), "reads the unknown projection 'unknown'"],
        [query({ sql: " " }), "needs sql"],
        [query({ params: "String" }), "needs an object for 'params'"],
        [query({ params: { title: "Date" } }), "'Date' for 'title' in 'params'"],
        [query({ params: { title: { elementType: "String" } } }), "which is no scalar type"],
        [query({ result: [] }), "needs an object for 'result'"],
        [query({ result: { id: "Object" } }), "'Object' for 'id' in 'result'"],
        [query({ params: {} }), "uses the param '$title', which is not in 'params'"],
        [query({ params: { title: "String", other: "Int" } }), "param 'other', which its sql"],
        [query({ sql: "SELECT $1;", params: {} }), "positional params"],
        [query({ sql: "SELECT $$a$$;", params: {} }), "dollar-quoted"],
    ])("rejects %j", (invalid, message) => {
        expect(() => ensureValidQueries(schema(invalid))).toThrow(message);
    });

    it("rejects the same name twice", () => {
        expect(() => ensureValidQueries(schema(query(), query()))).toThrow(
            "more than one query with the name 'q'"
        );
    });

    it("accepts a valid sort", () => {
        ensureValidQueries(
            schema(
                query({
                    result: { id: "ID", level: "Int|Null" },
                    sort: [{ field: "level", direction: "desc" }, { field: "id" }],
                })
            )
        );
    });

    it.each([
        ["a", "needs a list of columns for 'sort'"],
        [[], "needs a list of columns for 'sort'"],
        [[{ field: "other" }], "sorted by 'other', which is no column of its result"],
        [[{ field: "id; --" }], "which is no column of its result"],
        [[{ field: 1 }], "sorted by '1'"],
        [[{ field: "id", direction: "up" }], "unknown direction 'up'"],
        [[{ field: "id", other: 1 }], "unknown option 'other'"],
        [[{ field: "id" }, { field: "id", direction: "desc" }], "sorted by 'id' twice"],
    ])("rejects the sort %j", (sort, message) => {
        expect(() => ensureValidQueries(schema(query({ result: { id: "ID" }, sort })))).toThrow(
            message
        );
    });

    it("rejects a sort without a result", () => {
        expect(() => ensureValidQueries(schema(query({ sort: [{ field: "id" }] })))).toThrow(
            "no column of its result"
        );
    });

    it("accepts valid restrictions", () => {
        ensureValidPermissions(
            schema(
                query({
                    result: { id: "ID", orgId: "ID|Null", level: "Int" },
                    permissions: {
                        restrict: [
                            { claim: "org.id", matchesField: "orgId" },
                            { claim: "level", matchesField: "level" },
                        ],
                    },
                })
            )
        );
    });

    it.each([
        ["restrict", "a", "needs a list of restrictions"],
        ["restrict", [{ claim: "", matchesField: "id" }], "without a valid claim path"],
        ["restrict", [{ claim: "a..b", matchesField: "id" }], "without a valid claim path"],
        ["restrict", [{ claim: "a", matchesField: "id", other: 1 }], "unknown option 'other'"],
        ["restrict", [{ claim: "a", matchesField: "other" }], "'other', which is no column"],
        ["restrict", [{ claim: "a", matchesField: 1 }], "'1', which is no column"],
        // the column is used in the sql of the restriction
        ["restrict", [{ claim: "a", matchesField: "id; --" }], "which is no column"],
    ])("rejects the restrictions %j %j", (option, value, message) => {
        expect(() =>
            ensureValidPermissions(
                schema(query({ result: { id: "ID" }, permissions: { [option]: value } }))
            )
        ).toThrow(message);
    });

    it("rejects restrictions without a result", () => {
        expect(() =>
            ensureValidPermissions(
                schema(query({ permissions: { restrict: [{ claim: "a", matchesField: "id" }] } }))
            )
        ).toThrow("no column of its result");
    });

    it("rejects unknown and invalid permissions", () => {
        expect(() =>
            ensureValidPermissions(schema(query({ permissions: { write: ["a"] } })))
        ).toThrow("query 'q' has permissions for the unknown action 'write'");
        expect(() => ensureValidPermissions(schema(query({ permissions: { read: "a" } })))).toThrow(
            "query 'q' needs a list of scope names for 'read'"
        );
    });
});

describe("deploying queries", () => {
    beforeAll(migrate);

    const validate = (next: DeploymentSchema) =>
        runInTransaction("sequential", async db => {
            await db.query("DELETE FROM deployment;");
            await validateSchema(db, next);
            throw new Error("rollback");
        });

    it("rejects invalid queries and bad permissions of them", async () => {
        await expect(validate(schema(query({ projections: ["unknown"] })))).rejects.toThrow(
            "reads the unknown projection"
        );
        await expect(validate(schema(query({ permissions: { read: [1] } })))).rejects.toThrow(
            "needs a list of scope names"
        );
    });

    it("accepts valid queries", async () => {
        await expect(validate(schema(query()))).rejects.toThrow("rollback");
    });
});
