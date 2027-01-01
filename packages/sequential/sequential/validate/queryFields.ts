import type { PoolClient } from "pg";
import { compileQuerySql } from "@/sequential/querySql";
import type { DeploymentSchema, Projection, Query } from "@/sequential/types";

const VIEW = "sequential_query_check";

/**
 * Ensures that a query only uses fields with own permissions if everyone who can run it may read
 * them, or if it lists them in `exposedFields`: the permissions of the fields do not apply to it.
 *
 * Postgres tells which columns the sql uses, also by a `*`, in conditions and in CTEs. Needs the
 * (empty) data tables of the schema in the temporary schema of the transaction.
 */
export async function ensureFieldsMayBeRead(
    db: PoolClient,
    schema: DeploymentSchema,
    query: Query
) {
    const { read, exposedFields = [] } = query.permissions ?? {};

    // without scopes only superusers can run it, who can read everything
    if (!read?.length || !schema.projections.some(hasFieldPermissions)) {
        return;
    }

    const uses = await usedColumns(db, query);

    for (const projection of schema.projections) {
        for (const [path, permissions] of Object.entries(projection.permissions?.fields ?? {})) {
            const field = `${projection.name}.${path}`;

            // a nested field is a part of its column, the sql can take any of it
            if (
                uses(projection, path.split(".")[0]!) &&
                !read.every(scope => permissions?.read?.includes(scope)) &&
                !exposedFields.includes(field)
            ) {
                throw new Error(
                    `query '${query.name}' uses the field '${field}', whose permissions do not apply to queries - ` +
                        "please remove it, only give the query `read` scopes of the field, or add it to `exposedFields` if everyone with the scopes of the query may know its values"
                );
            }
        }
    }
}

const hasFieldPermissions = ({ permissions }: Projection) =>
    Object.keys(permissions?.fields ?? {}).length > 0;

type Uses = (projection: Projection, column: string) => boolean;

async function usedColumns(db: PoolClient, query: Query): Promise<Uses> {
    // a view cannot have params, their values do not matter here
    const { text } = compileQuerySql(query.sql, () => "NULL");

    await db.query("SAVEPOINT query_fields;");
    try {
        await db.query(
            `CREATE TEMP VIEW ${VIEW} AS SELECT 1 AS one FROM (${text.replace(/[\s;]+$/, "")}\n) AS t;`
        );
        // Postgres tracks the columns which a view needs
        const result = await db.query<{ table: string; column: string | null }>(/* sql */ `
            SELECT DISTINCT c.relname AS table, a.attname AS column
            FROM pg_rewrite r
            JOIN pg_depend d ON d.classid = 'pg_rewrite'::regclass AND d.objid = r.oid
                AND d.refclassid = 'pg_class'::regclass
            JOIN pg_class c ON c.oid = d.refobjid
            LEFT JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
                AND d.refobjsubid > 0
            WHERE r.ev_class = '${VIEW}'::regclass;
        `);
        const definition = await db.query<{ sql: string }>(
            `SELECT pg_get_viewdef('${VIEW}'::regclass) AS sql;`
        );

        // It does not track a row which is used as one value, like to_jsonb(t). In the definition
        // only these are left with a star, all others are replaced by the columns
        const wholeRows = definition.rows[0]!.sql.replace(/'(?:[^']|'')*'/g, "''").includes(".*");

        return ({ dataTableName }, column) =>
            result.rows.some(
                row =>
                    row.table === dataTableName.toLowerCase() &&
                    (wholeRows || row.column === column.toLowerCase())
            );
    } catch {
        // The query itself was planned already, it just cannot be a view, e.g. because of the type
        // of a param. Then it could use everything of its projections.
        return ({ name }) => (query.projections as string[]).includes(name);
    } finally {
        // removes the view too
        await db.query("ROLLBACK TO SAVEPOINT query_fields;");
        await db.query("RELEASE SAVEPOINT query_fields;");
    }
}
