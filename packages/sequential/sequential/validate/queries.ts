import { compileQuerySql } from "@/sequential/querySql";
import type { DeploymentSchema } from "@/sequential/types";

const SCALAR = /^(String|ID|Int|Float|Boolean)(\|Null)?$/;

const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

/** the types reject most of this already, but they can be bypassed */
export function ensureValidQueries(schema: DeploymentSchema) {
    const names = new Set<string>();

    for (const query of schema.queries ?? []) {
        const where = `query '${query.name}'`;

        if (typeof query.name !== "string" || !query.name) {
            throw new Error("a query needs a name");
        }
        if (names.has(query.name)) {
            throw new Error(`there is more than one query with the name '${query.name}'`);
        }
        names.add(query.name);

        ensureValidProjections(schema, where, query.projections);
        ensureValidColumns(where, "params", query.params);
        ensureValidColumns(where, "result", query.result);
        ensureValidSort(where, query);
        ensureValidSql(where, query);
    }
}

function ensureValidProjections(schema: DeploymentSchema, where: string, projections: unknown) {
    if (!Array.isArray(projections) || !projections.length) {
        throw new Error(`${where} needs a list of the projections it reads`);
    }

    for (const name of projections) {
        if (!schema.projections.some(projection => projection.name === name)) {
            throw new Error(`${where} reads the unknown projection '${String(name)}'`);
        }
    }
}

function ensureValidColumns(where: string, option: string, columns: unknown) {
    if (columns === undefined) {
        return;
    }
    if (!isObject(columns)) {
        throw new Error(`${where} needs an object for '${option}'`);
    }

    for (const [name, type] of Object.entries(columns)) {
        if (typeof type !== "string" || !SCALAR.test(type)) {
            throw new Error(
                `${where} has '${String(type)}' for '${name}' in '${option}', which is no scalar type`
            );
        }
    }
}

function ensureValidSql(where: string, query: { sql: string; params?: object }) {
    if (typeof query.sql !== "string" || !query.sql.trim()) {
        throw new Error(`${where} needs sql`);
    }

    let used: string[];
    try {
        used = compileQuerySql(query.sql).names;
    } catch (error) {
        throw new Error(`${where}: ${(error as Error).message}`, { cause: error });
    }

    const declared = Object.keys(query.params ?? {});

    for (const name of used) {
        if (!declared.includes(name)) {
            throw new Error(`${where} uses the param '$${name}', which is not in 'params'`);
        }
    }
    for (const name of declared) {
        if (!used.includes(name)) {
            throw new Error(`${where} has the param '${name}', which its sql does not use`);
        }
    }
}

/** the columns are used unquoted in the sql which sorts and pages, like the ones of restrictions */
function ensureValidSort(where: string, query: { sort?: unknown; result?: unknown }) {
    if (query.sort === undefined) {
        return;
    }
    if (!Array.isArray(query.sort) || !query.sort.length) {
        throw new Error(`${where} needs a list of columns for 'sort'`);
    }

    const fields = new Set<string>();

    for (const { field, direction, ...other } of query.sort) {
        if (Object.keys(other).length) {
            throw new Error(
                `${where} has a sort with the unknown option '${Object.keys(other)[0]}'`
            );
        }
        if (
            typeof field !== "string" ||
            !/^[A-Za-z_][A-Za-z0-9_]*$/.test(field) ||
            !isObject(query.result) ||
            !Object.hasOwn(query.result, field)
        ) {
            throw new Error(
                `${where} is sorted by '${String(field)}', which is no column of its result`
            );
        }
        if (direction !== undefined && direction !== "asc" && direction !== "desc") {
            throw new Error(
                `${where} sorts '${field}' in the unknown direction '${String(direction)}'`
            );
        }
        if (fields.has(field)) {
            throw new Error(`${where} is sorted by '${field}' twice`);
        }
        fields.add(field);
    }
}
