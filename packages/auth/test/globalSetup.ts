import { Client } from "pg";
import type { TestProject } from "vitest/node";

// the same as in packages/sequential: only one test run of the repository uses the Postgres at a time
const TEST_RUN_LOCK = 7236001;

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

    const dropDatabases = async () => {
        const databases = await client.query(
            "SELECT datname FROM pg_database WHERE starts_with(datname, 'test_auth_');"
        );

        for (const { datname } of databases.rows as { datname: string }[]) {
            await client.query(`DROP DATABASE IF EXISTS "${datname}" WITH (FORCE);`);
        }
    };

    // every run starts without tenants and without deployments of earlier runs
    await dropDatabases();
    await client.query("CREATE DATABASE test_auth_sequential;");

    return async () => {
        await dropDatabases();
        // closing the connection releases the lock, also if the process dies
        await client.end();
    };
}
