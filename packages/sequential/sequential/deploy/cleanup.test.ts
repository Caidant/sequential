import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { migrate } from "@/sequential/db/migration";
import { createDatabase, lock, runInTransaction } from "@/sequential/db/postgres";
import { createDataTables } from "@/sequential/deploy/dataTables";
import { cleanup } from "@/sequential/deploySchema";
import { storeSchema } from "@/sequential/persistence/schema";
import type { DeploymentSchema } from "@/sequential/types";
import { sq } from "@/test/app/sequential";

const tenantId = "test_cleanup";
const tenantDb = `s_${tenantId}`;
const ids = ["test-cleanup-a", "test-cleanup-b"] as const;
const [a, b] = ids;

const schemaWith = (name: string): DeploymentSchema => ({
    events: [],
    projections: [
        {
            name,
            dataTableName: name,
            fields: { title: "String" },
            upsert: {},
            logic: () => ({}),
        },
    ],
});

const sql = (query: string, params: unknown[] = []) =>
    runInTransaction("sequential", db => db.query(query, params));

// the max age of these tests is huge, so that deployments of other tests are never touched
const maxAgeHours = 24 * 365 * 10;

async function store(id: string, table: string, ageHours: number) {
    await runInTransaction("sequential", async db => {
        const schema = schemaWith(table);
        await createDataTables(db, schema);
        await storeSchema(db, schema, id, "");
        await db.query(
            "UPDATE deployment SET created_at = now() - make_interval(hours => $2) WHERE id = $1;",
            [id, ageHours]
        );
    });
}

const old = (id: string, table: string) => store(id, table, maxAgeHours + 24);

async function deployments() {
    const result = await sql("SELECT id FROM deployment WHERE id = ANY($1) ORDER BY id;", [ids]);
    return result.rows.map(row => row.id as string);
}

async function tables() {
    return await runInTransaction(tenantDb, async db => {
        const result = await db.query(
            "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name LIKE 'cleanup_%' ORDER BY table_name;"
        );
        return result.rows.map(row => row.table_name as string);
    });
}

async function cleanUp() {
    await sql("DELETE FROM deployment WHERE id = ANY($1);", [ids]);
    await runInTransaction(tenantDb, db => db.query("DROP TABLE IF EXISTS cleanup_a, cleanup_b;"));
}

describe("auto rollback", () => {
    // other tests might have left a promoted deployment behind
    let previouslyPromoted: string[] = [];

    beforeAll(async () => {
        await migrate();
        await createDatabase(tenantDb);
        const result = await sql(
            "UPDATE deployment SET promoted = false WHERE promoted RETURNING id;"
        );
        previouslyPromoted = result.rows.map(row => row.id as string);
        // they must not look like expired deployments while they are not promoted
        await sql("UPDATE deployment SET created_at = now() WHERE id = ANY($1);", [
            previouslyPromoted,
        ]);
        await sql("INSERT INTO tenant (id) VALUES ($1) ON CONFLICT DO NOTHING;", [tenantId]);
    });

    beforeEach(async () => {
        vi.stubEnv("SEQUENTIAL_DEPLOYMENT_MAX_AGE_HOURS", String(maxAgeHours));
        await cleanUp();
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
    });

    afterAll(async () => {
        await cleanUp();
        await sql("DELETE FROM tenant WHERE id = $1;", [tenantId]);
        await sql("UPDATE deployment SET promoted = true WHERE id = ANY($1);", [
            previouslyPromoted,
        ]);
    });

    it("removes an old deployment and its tables, and keeps a younger one", async () => {
        await old(a, "cleanup_a");
        await store(b, "cleanup_b", maxAgeHours - 24);

        expect(await cleanup()).toEqual({ rolledBack: [a], failed: [] });

        expect(await deployments()).toEqual([b]);
        expect(await tables()).toEqual(["cleanup_b"]);
    });

    it("also removes a failed deployment", async () => {
        await old(a, "cleanup_a");
        await sql("UPDATE deployment SET failed = true WHERE id = $1;", [a]);

        expect(await cleanup()).toEqual({ rolledBack: [a], failed: [] });
    });

    it.each(["promoted", "superseded"])("keeps an old deployment which is %s", async column => {
        await old(a, "cleanup_a");
        await sql(`UPDATE deployment SET ${column} = true WHERE id = $1;`, [a]);

        expect(await cleanup()).toEqual({ rolledBack: [], failed: [] });

        expect(await deployments()).toEqual([a]);
        expect(await tables()).toEqual(["cleanup_a"]);
    });

    it("keeps tables which a remaining deployment uses", async () => {
        await old(a, "cleanup_a");
        await store(b, "cleanup_a", 0);

        expect(await cleanup()).toEqual({ rolledBack: [a], failed: [] });

        expect(await tables()).toEqual(["cleanup_a"]);
    });

    it("drops a table which only expired deployments share", async () => {
        await old(a, "cleanup_a");
        await old(b, "cleanup_a");

        expect(await cleanup()).toEqual({ rolledBack: [a, b], failed: [] });

        expect(await tables()).toEqual([]);
    });

    it("keeps a deployment which is promoted while the cleanup waits for the lock", async () => {
        await old(a, "cleanup_a");
        let running: ReturnType<typeof cleanup>;

        await runInTransaction("sequential", async db => {
            await lock(db, "schema");
            running = cleanup();

            await vi.waitFor(async () => {
                const waiting = await sql(
                    "SELECT FROM pg_locks l JOIN pg_database d ON d.oid = l.database WHERE d.datname = 'test_sequential' AND l.locktype = 'advisory' AND NOT l.granted;"
                );
                expect(waiting.rowCount).toBeGreaterThan(0);
            });

            await db.query("UPDATE deployment SET promoted = true WHERE id = $1;", [a]);
        });

        expect(await running!).toEqual({ rolledBack: [], failed: [] });
        expect(await deployments()).toEqual([a]);
        expect(await tables()).toEqual(["cleanup_a"]);
    });

    it("continues with the others if one cannot be rolled back", async () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        await old(a, "cleanup_a");
        await old(b, "cleanup_b");
        // a view on the table prevents dropping it
        await runInTransaction(tenantDb, db =>
            db.query("CREATE VIEW blocking_cleanup AS SELECT * FROM cleanup_a;")
        );

        try {
            expect(await cleanup()).toEqual({
                rolledBack: [b],
                failed: [{ deploymentId: a, error: expect.stringContaining("cleanup_a") }],
            });
            expect(await deployments()).toEqual([a]);
        } finally {
            await runInTransaction(tenantDb, db => db.query("DROP VIEW blocking_cleanup;"));
        }
    });

    it.each([undefined, ""])("does nothing if the max age is %j", async value => {
        vi.stubEnv("SEQUENTIAL_DEPLOYMENT_MAX_AGE_HOURS", value);
        await old(a, "cleanup_a");

        expect(await cleanup()).toEqual({ rolledBack: [], failed: [] });

        expect(await deployments()).toEqual([a]);
    });

    it.each(["0", "-1", "3d", "Infinity"])("rejects the max age %j", async value => {
        vi.stubEnv("SEQUENTIAL_DEPLOYMENT_MAX_AGE_HOURS", value);
        await old(a, "cleanup_a");

        await expect(cleanup()).rejects.toThrow("has to be a positive number of hours");

        expect(await deployments()).toEqual([a]);
    });

    describe("route", () => {
        const call = (token: string | null, method = "GET") =>
            sq.schema.handleCleanup(
                new Request("https://app.example.com/.well-known/sequential/cleanup", {
                    method,
                    headers: token === null ? {} : { authorization: `Bearer ${token}` },
                })
            );

        beforeEach(async () => {
            vi.stubEnv("SEQUENTIAL_DEPLOY_SECRET", "deploy-secret-which-is-long-enough");
            vi.stubEnv("CRON_SECRET", "cron-secret-which-is-long-enough!!");
            await old(a, "cleanup_a");
        });

        it.each([
            ["GET", "cron-secret-which-is-long-enough!!"],
            ["POST", "deploy-secret-which-is-long-enough"],
        ])("rolls back on %s with %s", async (method, token) => {
            const response = await call(token, method);

            expect(response.status).toBe(200);
            expect(await response.json()).toEqual({ rolledBack: [a], failed: [] });
        });

        it.each([null, "", "wrong"])("rejects the token %j", async token => {
            expect((await call(token)).status).toBe(401);
            expect(await deployments()).toEqual([a]);
        });

        it("rejects other methods", async () => {
            expect((await call("cron-secret-which-is-long-enough!!", "DELETE")).status).toBe(405);
            expect(await deployments()).toEqual([a]);
        });

        it("fails without any configured secret, instead of being open", async () => {
            vi.stubEnv("SEQUENTIAL_DEPLOY_SECRET", "");
            vi.stubEnv("CRON_SECRET", "");

            await expect(call("")).rejects.toThrow(
                "the config `secrets.deploy` or `secrets.cron` is required"
            );
            expect(await deployments()).toEqual([a]);
        });

        it("answers with 500 if a rollback failed", async () => {
            vi.spyOn(console, "error").mockImplementation(() => {});
            await runInTransaction(tenantDb, db =>
                db.query("CREATE VIEW blocking_cleanup AS SELECT * FROM cleanup_a;")
            );

            try {
                expect((await call("cron-secret-which-is-long-enough!!")).status).toBe(500);
            } finally {
                await runInTransaction(tenantDb, db => db.query("DROP VIEW blocking_cleanup;"));
            }
        });
    });
});
