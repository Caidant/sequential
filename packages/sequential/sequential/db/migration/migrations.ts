import { runInTransaction } from "@/sequential/db/postgres";

export const migrations: Record<number, () => Promise<void>> = {
    202611282351: async () => {
        await runInTransaction("sequential", async db => {
            await db.query(/* sql */ `
                CREATE TABLE IF NOT EXISTS tenant (
                    id VARCHAR(255) NOT NULL PRIMARY KEY
                );
            `);

            await db.query(/* sql */ `
                CREATE TABLE IF NOT EXISTS deployment (
                    id VARCHAR(255) NOT NULL PRIMARY KEY,
                    parent_id VARCHAR(255) NULL,
                    schema JSONB NOT NULL,
                    promoted BOOLEAN NOT NULL DEFAULT FALSE,
                    webhook_url VARCHAR(255) NULL,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
                );
            `);

            await db.query(/* sql */ `
                CREATE TABLE IF NOT EXISTS projection_deployment_done (
                    data_table_name VARCHAR(255) NOT NULL,
                    tenant_id VARCHAR(255) NOT NULL,
                    PRIMARY KEY (data_table_name, tenant_id)
                );
            `);
        });
    },
    202612141900: async () => {
        await runInTransaction("sequential", async db => {
            // set if the deployment has missed an event
            await db.query(/* sql */ `
                ALTER TABLE deployment ADD COLUMN IF NOT EXISTS failed BOOLEAN NOT NULL DEFAULT FALSE;
            `);
        });
    },
    202612152220: async () => {
        await runInTransaction("sequential", async db => {
            // set once another deployment was promoted in its place. It is not alive anymore
            await db.query(/* sql */ `
                ALTER TABLE deployment ADD COLUMN IF NOT EXISTS superseded BOOLEAN NOT NULL DEFAULT FALSE;
            `);
        });
    },
};
