import { createDatabase, runInTransaction } from "@/sequential/db/postgres";
import { migrations } from "./migrations";

export async function migrate() {
    await createDatabase("sequential");

    await runInTransaction("sequential", async db => {
        await db.query(/* sql */ `
            CREATE TABLE IF NOT EXISTS migration (
                version BIGINT PRIMARY KEY,
                applied_at TIMESTAMP NOT NULL DEFAULT NOW()
            );
        `);

        const result = await db.query(/* sql */ `SELECT version FROM migration;`);

        const appliedVersions = result.rows.map(row => Number(row.version));

        const versionsToApply = Object.keys(migrations)
            .map(Number)
            .filter(version => !appliedVersions.includes(version))
            .sort((a, b) => a - b);

        for (const version of versionsToApply) {
            console.log(`Applying migration version: ${version}`);
            await migrations[version]!();
            await db.query(/* sql */ `INSERT INTO migration (version) VALUES ($1);`, [version]);
            console.log(`Finished migration version: ${version}`);
        }
    });
}
