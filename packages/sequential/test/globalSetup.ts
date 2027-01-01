import { Client } from "pg";
import type { TestProject } from "vitest/node";

export const TEST_RUN_LOCK = 7236001;

// all tests share the databases of one Postgres, so only one test run may use it at a time
export default async function (project: TestProject) {
    const url = project.config.env.DATABASE_URL;
    const client = new Client({ connectionString: `${url}/postgres` });

    try {
        await client.connect();
    } catch (error) {
        throw new Error(
            "unable to connect to the Postgres of the tests, start it with `docker compose up -d --wait`",
            { cause: error }
        );
    }

    const result = await client.query("SELECT pg_try_advisory_lock($1) AS locked;", [
        TEST_RUN_LOCK,
    ]);

    if (!result.rows[0].locked) {
        console.log("Waiting for another test run on this database to finish …");
        await client.query("SELECT pg_advisory_lock($1);", [TEST_RUN_LOCK]);
    }

    // closing the connection releases the lock, also if the process dies
    return () => client.end();
}
