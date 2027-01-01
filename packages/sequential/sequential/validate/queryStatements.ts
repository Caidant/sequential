import type { Caller } from "@/schema/types/permission";
import { runInTransaction } from "@/sequential/db/postgres";
import { createDataTableForProjection } from "@/sequential/deploy/dataTables";
import { statementsOf } from "@/sequential/query";
import type { DeploymentSchema, Query } from "@/sequential/types";
import { ensureFieldsMayBeRead } from "./queryFields";

const rollback = new Error("rollback");

/**
 * Lets Postgres parse and plan every query (as it is run for a caller who is restricted by claims,
 * if it has restrictions) against empty copies of the data tables, so that
 * syntax errors, unknown tables and columns and params of unclear types fail the deployment
 * instead of the first call. Also ensures that they use no fields which their callers may not
 * read. Needs no tenant. The copies are temporary, nothing is kept.
 */
export async function ensureQueriesRun(schema: DeploymentSchema) {
    if (!schema.queries?.length) {
        return;
    }

    try {
        await runInTransaction("sequential", async db => {
            // everything is created in, and found in, the temporary schema of this transaction
            await db.query("SET LOCAL search_path = pg_temp;");

            for (const projection of schema.projections) {
                await createDataTableForProjection(projection, db);
            }

            for (const query of schema.queries!) {
                // every way it is run: for all rows, a page, and the pages before and after a cursor
                for (const text of statementsOf(sampleCaller(query), query)) {
                    try {
                        await db.query(`PREPARE query_check AS ${text}`);
                        await db.query("DEALLOCATE query_check;");
                    } catch (error) {
                        throw new Error(
                            `query '${query.name}' cannot be run: ${(error as Error).message}`,
                            { cause: error }
                        );
                    }
                }

                await ensureFieldsMayBeRead(db, schema, query);
            }

            throw rollback;
        });
    } catch (error) {
        if (error !== rollback) {
            throw error;
        }
    }
}

const SAMPLES: Record<string, unknown> = { Int: 1, Float: 1, Boolean: true };

/** a caller whose claims match all restrictions, so that their conditions are part of the sql */
function sampleCaller(query: Query): Caller {
    const claims: Record<string, unknown> = {};

    for (const { claim, matchesField } of query.permissions?.restrict ?? []) {
        const type = query.result![matchesField]!.split("|")[0]!;
        const keys = claim.split(".");
        let target = claims;

        for (const key of keys.slice(0, -1)) {
            if (typeof target[key] !== "object") {
                target[key] = {};
            }
            target = target[key] as Record<string, unknown>;
        }
        target[keys.at(-1)!] = SAMPLES[type] ?? "sample";
    }

    return { scopes: [], claims };
}
