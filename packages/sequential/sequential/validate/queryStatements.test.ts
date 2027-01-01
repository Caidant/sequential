import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "@/sequential/db/migration";
import { runInTransaction } from "@/sequential/db/postgres";
import { deploy } from "@/sequential/deploySchema";
import type { DeploymentSchema, Projection, Query } from "@/sequential/types";
import { ensureQueriesRun } from "./queryStatements";

// "tenant" is a table of the sequential database, the copies must not touch it
const projection: Projection = {
    name: "checkItems",
    dataTableName: "tenant",
    fields: { title: "String", rank: "Int", tags: { elementType: "String" } },
    index: ["rank", "tags"],
    upsert: {},
    logic: () => ({}),
};

const query = (sql: string, params?: Record<string, string>) =>
    ({ name: "q", projections: ["checkItems"], sql, params }) as Query;

const schema = (...queries: Query[]): DeploymentSchema => ({
    events: [],
    projections: [projection],
    queries,
});

describe("running queries before deploying", () => {
    beforeAll(migrate);

    it("accepts queries which work, also with params and CTEs", async () => {
        await ensureQueriesRun(schema());
        await ensureQueriesRun(
            schema(
                query("SELECT id, title FROM tenant WHERE rank > $min AND title = $title;", {
                    min: "Int",
                    title: "String",
                }),
                query("WITH t AS (SELECT id FROM tenant) SELECT * FROM t JOIN tenant ON TRUE;")
            )
        );
    });

    it.each([
        ["SELEC id FROM tenant;", /syntax error/],
        ["SELECT id FROM unknown_table;", /unknown_table/],
        ["SELECT unknown_column FROM tenant;", /unknown_column/],
        // the real tables of the sequential database are not visible
        ["SELECT created_at FROM deployment;", /deployment/],
        // a number compared with text
        ["SELECT id FROM tenant WHERE rank = $value::text;", /operator does not exist/],
    ])("rejects %s", async (sql, message) => {
        await expect(ensureQueriesRun(schema(query(sql, { value: "String" })))).rejects.toThrow(
            message
        );
    });

    it("also runs the sql which limits the rows by claims", async () => {
        const restricted = (sql: string, column = "rank") =>
            ({
                ...query(sql),
                result: { id: "ID", [column]: "Int" },
                permissions: { restrict: [{ claim: "a.b", matchesField: column }] },
            }) as Query;

        await ensureQueriesRun(schema(restricted("SELECT id, rank FROM tenant;")));
        await ensureQueriesRun(schema(restricted("SELECT id, rank FROM tenant ORDER BY id")));
        // the restricted column is not in the rows
        await expect(
            ensureQueriesRun(schema(restricted("SELECT id, rank AS other FROM tenant;")))
        ).rejects.toThrow("query 'q' cannot be run");
        // postgres lowercases an alias, which fits the name of a column which is restricted
        await ensureQueriesRun(schema(restricted("SELECT id, rank AS Rank FROM tenant;", "Rank")));
        // a quoted alias keeps its capitals, the restriction does not find it
        await expect(
            ensureQueriesRun(schema(restricted('SELECT id, rank AS "Rank" FROM tenant;', "Rank")))
        ).rejects.toThrow("query 'q' cannot be run");
    });

    it("also runs the sql which sorts and pages", async () => {
        const sorted = (sql: string, sort: object[]) =>
            ({ ...query(sql), result: { id: "ID", rank: "Int" }, sort }) as Query;

        await ensureQueriesRun(
            schema(
                sorted("SELECT id, rank FROM tenant", [
                    { field: "rank", direction: "desc" },
                    { field: "id" },
                ])
            )
        );
        // not returned by the sql, so it cannot be sorted by
        await expect(
            ensureQueriesRun(
                schema(
                    sorted("SELECT id, rank AS other FROM tenant", [
                        { field: "id" },
                        { field: "rank" },
                    ])
                )
            )
        ).rejects.toThrow("query 'q' cannot be run");
    });

    it("also runs the sql which paginates", async () => {
        // fine on its own, but the comment swallows what a page adds
        await expect(
            ensureQueriesRun(schema(query("SELECT id FROM tenant; -- all of them")))
        ).rejects.toThrow("query 'q' cannot be run");
    });

    it("names the query which does not work", async () => {
        await expect(
            ensureQueriesRun(
                schema(query("SELECT id FROM tenant;"), query("SELECT x FROM tenant;"))
            )
        ).rejects.toThrow("query 'q' cannot be run");
    });

    it("keeps nothing", async () => {
        await ensureQueriesRun(schema(query("SELECT title FROM tenant;")));

        await runInTransaction("sequential", async db => {
            const columns = await db.query(
                "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'tenant';"
            );
            expect(columns.rows.map(row => row.column_name)).not.toContain("title");
        });
    });

    it("fails a deployment before anything is created", async () => {
        await expect(
            deploy(schema(query("SELECT nothing FROM tenant;")), "", async () => {})
        ).rejects.toThrow("query 'q' cannot be run");
    });
});

describe("queries on fields with own permissions", () => {
    const people: Projection = {
        name: "checkPeople",
        dataTableName: "check_people",
        fields: {
            name: "String",
            Salary: "Int",
            address: { data: { city: "String", street: "String" } },
            boss: { projection: "checkPeople" },
        },
        upsert: {},
        permissions: {
            read: ["staff"],
            fields: { Salary: { read: ["payroll", "admin"] }, "address.street": { read: ["hr"] } },
        },
        logic: () => ({}),
    };
    const run = (sql: string, permissions: object = { read: ["staff"] }, params?: object) =>
        ensureQueriesRun({
            events: [],
            projections: [projection, people],
            queries: [
                { name: "q", projections: ["checkPeople"], sql, params, permissions } as Query,
            ],
        });
    // only there if the deployment is not rejected
    afterAll(() =>
        runInTransaction("sequential", async db => {
            await db.query("DELETE FROM deployment WHERE id = $1;", [
                process.env.VERCEL_DEPLOYMENT_ID,
            ]);
        })
    );

    const salary = "query 'q' uses the field 'checkPeople.Salary'";
    const street = "query 'q' uses the field 'checkPeople.address.street'";

    beforeAll(migrate);

    it.each([
        ["SELECT id, salary FROM check_people;", salary],
        ["SELECT id, SALARY AS name FROM check_people;", salary],
        ['SELECT id, "salary" FROM check_people;', salary],
        ["SELECT * FROM check_people;", salary],
        ["SELECT p.* FROM check_people p;", salary],
        // the whole row as one value
        ["SELECT p FROM check_people p;", salary],
        ["SELECT to_jsonb(p) AS person FROM check_people p;", salary],
        ["SELECT SUM(salary) AS total FROM check_people;", salary],
        // not in the result, but it tells something about the value
        ["SELECT id FROM check_people WHERE salary > 100;", salary],
        ["SELECT id FROM check_people ORDER BY salary;", salary],
        ["SELECT a.id FROM check_people a JOIN check_people b USING (salary);", salary],
        ["WITH x AS (SELECT * FROM check_people) SELECT id FROM x;", salary],
        ["SELECT id FROM tenant WHERE rank IN (SELECT salary FROM check_people);", salary],
        ["SELECT id, address FROM check_people;", street],
        ["SELECT id, address->>'street' AS street FROM check_people;", street],
    ])("are rejected: %s", async (sql, message) => {
        await expect(run(sql)).rejects.toThrow(message);
    });

    it.each([
        "SELECT id, name, boss FROM check_people;",
        "SELECT COUNT(*) AS count FROM check_people;",
        // only the name of something else
        "SELECT id, 'salary' AS title, name AS salary FROM check_people; ",
        "SELECT id /* salary */ FROM check_people WHERE name LIKE '%.*';",
        "SELECT a.id FROM check_people a JOIN check_people b ON a.boss = b.id;",
        "SELECT * FROM tenant;",
    ])("are accepted without such a field: %s", async sql => {
        await run(sql);
    });

    it("compare all scopes of the query with the ones of the field", async () => {
        const sql = "SELECT id, salary FROM check_people;";

        await run(sql, { read: ["payroll"] });
        await run(sql, { read: ["payroll", "admin"] });
        // someone with only `staff` could run it too
        await expect(run(sql, { read: ["payroll", "staff"] })).rejects.toThrow(salary);
        // only superusers can run it, who can read everything
        await run(sql, {});
        await run(sql, { read: [] });
    });

    it("can expose a field on purpose, but only the named one", async () => {
        const exposed = (sql: string, ...exposedFields: string[]) =>
            run(sql, { read: ["staff"], exposedFields });

        await exposed("SELECT AVG(salary) AS average FROM check_people;", "checkPeople.Salary");
        await exposed(
            "SELECT * FROM check_people;",
            "checkPeople.Salary",
            "checkPeople.address.street"
        );
        await expect(exposed("SELECT * FROM check_people;", "checkPeople.Salary")).rejects.toThrow(
            street
        );
    });

    it("also check queries with params", async () => {
        const permissions = { read: ["staff"] };
        const where = "WHERE name = $name AND ($name IS NOT NULL OR id = $name) LIMIT $count";
        const params = { name: "String", count: "Int" };

        await run(`SELECT id FROM check_people ${where};`, permissions, params);
        await expect(
            run(`SELECT id, salary FROM check_people ${where};`, permissions, params)
        ).rejects.toThrow(salary);
    });

    it("fail the deployment", async () => {
        await expect(
            deploy(
                {
                    events: [],
                    projections: [people],
                    queries: [
                        {
                            name: "q",
                            projections: ["checkPeople"],
                            sql: "SELECT id, salary FROM check_people;",
                            permissions: { read: ["staff"] },
                        } as Query,
                    ],
                },
                "",
                async () => {}
            )
        ).rejects.toThrow(salary);
    });
});
