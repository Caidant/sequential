import { Client } from "pg";
import { describe, expect, it } from "vitest";
import { createDatabase, runInTransaction } from "@/sequential/db/postgres";
import { TEST_RUN_LOCK } from "@/test/globalSetup";

const url = process.env.DATABASE_URL!;

describe("test environment", () => {
    // the tests drop tables, also ones of tenants they did not create
    it.each(["sequential", "s_environment"])(
        "does not use the database '%s' of local development",
        async name => {
            await createDatabase(name);

            const result = await runInTransaction(name, db =>
                db.query("SELECT current_database() AS name;")
            );
            expect(result.rows[0].name).toBe(`test_${name}`);
        }
    );

    it("keeps other test runs away from the database until this one is finished", async () => {
        const client = new Client({ connectionString: `${url}/postgres` });
        await client.connect();

        try {
            const result = await client.query("SELECT pg_try_advisory_lock($1) AS locked;", [
                TEST_RUN_LOCK,
            ]);
            expect(result.rows[0].locked).toBe(false);
        } finally {
            await client.end();
        }
    });
});
