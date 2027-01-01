import { attachDatabasePool } from "@vercel/functions";
import type { Pool, PoolClient } from "pg";
import { databaseUrl } from "@/sequential/config";
import { assertValidTenantId, databaseName } from "./name";

/**
 * "lockHolder" is for queries which someone waits for while holding row locks. Publishes waiting for
 * these locks must not be able to use up the connections for them.
 */
export type PoolName = "default" | "lockHolder";

interface DbPool {
    connect: (db: string, pool?: PoolName) => Promise<PoolClient>;
}

const poolMap: Record<string, Pool> = {};

export const dbPool: DbPool = {
    connect: async (db: string, pool: PoolName = "default") => {
        // the name becomes a part of the url, where `?host=` would send the password to another server
        if (db.startsWith("s_")) {
            assertValidTenantId(db.slice("s_".length));
        }

        const url = databaseUrl();
        // "postgres" is the one of the server, to create the others
        const name = db === "postgres" ? db : databaseName(db);
        const key = `${pool}:${url}/${name}`;

        if (!poolMap[key]) {
            const { Pool } = await import("pg");

            poolMap[key] = new Pool({
                connectionString: `${url}/${name}`,
                idleTimeoutMillis: 5000, // 5 seconds
                min: 1,
            });

            // Attach the pool to ensure idle connections close before suspension
            attachDatabasePool(poolMap[key]);
        }
        return await poolMap[key].connect();
    },
};

export function isDatabaseDoesNotExistError(error: unknown): boolean {
    return typeof error === "object" && error !== null && "code" in error && error.code === "3D000";
}

type RunAfterCommitFunc = () => Promise<void>;

function newTransactionContext() {
    const runAfterCommitFuncs: RunAfterCommitFunc[] = [];

    return {
        runAfterCommit: (func: RunAfterCommitFunc) => {
            runAfterCommitFuncs.push(func);
        },
        runAll: async () => {
            await Promise.all(runAfterCommitFuncs.map(func => func()));
        },
    };
}

type TransactionContext = ReturnType<typeof newTransactionContext>;

type TransactionCallback<Result> = (
    client: PoolClient,
    context: TransactionContext
) => Promise<Result>;

export async function runInTransaction<Result>(
    db: string,
    callback: TransactionCallback<Result>,
    pool?: PoolName
): Promise<Result> {
    const client = await dbPool.connect(db, pool);
    const publishContext = newTransactionContext();
    let result: Result;

    try {
        await client.query("BEGIN");
        result = await callback(client, publishContext);
        await client.query("COMMIT");
    } catch (error) {
        await client.query("ROLLBACK");
        throw error;
    } finally {
        client.release();
    }

    await publishContext.runAll();
    return result;
}

/**
 * For callbacks which need session locks spanning several transactions on the same connection.
 * All session locks are released at the end.
 */
export async function runWithSession<Result>(
    db: string,
    callback: (
        client: PoolClient,
        transaction: <T>(run: () => Promise<T>) => Promise<T>
    ) => Promise<Result>
): Promise<Result> {
    const client = await dbPool.connect(db);

    try {
        return await callback(client, async run => {
            try {
                await client.query("BEGIN");
                const result = await run();
                await client.query("COMMIT");
                return result;
            } catch (error) {
                await client.query("ROLLBACK");
                throw error;
            }
        });
    } finally {
        await client.query("SELECT pg_advisory_unlock_all();");
        client.release();
    }
}

export function lockSession(client: PoolClient, lockName: string) {
    return client.query(/* sql */ `SELECT pg_advisory_lock(hashtext($1));`, [lockName]);
}

export async function createDatabase(dbName: string) {
    const baseDb = await dbPool.connect("postgres");
    const sanitizedDbName = databaseName(dbName).replace(/[^a-zA-Z0-9_-]/g, "");

    try {
        await baseDb.query(/* sql */ `CREATE DATABASE "${sanitizedDbName}";`);
    } catch (error) {
        // it exists already, or someone else has created it at the same time
        const { code } = error as { code?: string };
        if (code !== "42P04" && code !== "23505") {
            throw error;
        }
    } finally {
        baseDb.release();
    }
}

export function lock(db: PoolClient, lockName: string) {
    return db.query(/* sql */ `SELECT pg_advisory_xact_lock(hashtext($1));`, [lockName]);
}

/** held by everyone who appends to the event log of a tenant, until the event is committed */
export function lockEventLogShared(db: PoolClient) {
    return db.query(/* sql */ `SELECT pg_advisory_xact_lock_shared(hashtext('event_log'));`);
}

/** waits for all running publishes and blocks new ones until the session ends */
export function lockEventLogExclusive(client: PoolClient) {
    return lockSession(client, "event_log");
}

/** like lockEventLogExclusive, until the end of the transaction */
export function lockEventLogExclusiveInTransaction(db: PoolClient) {
    return lock(db, "event_log");
}

export type DbOrTenant = string | PoolClient;

export function isDb(dbOrTenant: DbOrTenant): dbOrTenant is PoolClient {
    return (dbOrTenant as PoolClient).query !== undefined;
}

export async function runWithDbOrTenant<Result>(
    dbOrTenant: DbOrTenant,
    callback: TransactionCallback<Result>
): Promise<Result> {
    if (isDb(dbOrTenant)) {
        const runContext = newTransactionContext();
        return await callback(dbOrTenant, runContext);
    } else {
        return await runInTransaction(`s_${dbOrTenant}`, async (db, transactionContext) => {
            return await callback(db, transactionContext);
        });
    }
}
