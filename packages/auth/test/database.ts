import { Client } from "pg";

/** what is stored, past everything the package and sequential offer */
export async function runInTestDatabase(name: string, sql: string, values: unknown[] = []) {
    const client = new Client({
        connectionString: `${process.env.DATABASE_URL}/test_auth_${name}`,
    });
    await client.connect();

    try {
        return (await client.query(sql, values)).rows as Record<string, unknown>[];
    } finally {
        await client.end();
    }
}
