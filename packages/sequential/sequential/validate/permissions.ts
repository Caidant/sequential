import type { ProjectionField } from "@/schema/types/projection";
import { isFileField } from "@/sequential/schema";
import type { DeploymentSchema, Projection } from "@/sequential/types";

/** the types reject most of this already, but they can be bypassed */
export function ensureValidPermissions(schema: DeploymentSchema) {
    ensureValidQueryPermissions(schema);

    for (const event of schema.events) {
        ensureValidScopes(`event '${event.name}'`, event.permissions ?? {}, ["publish", "read"]);
    }

    for (const projection of schema.projections) {
        const {
            fields: fieldPermissions = {},
            restrict,
            ...permissions
        } = projection.permissions ?? {};
        const where = `projection '${projection.name}'`;

        ensureValidScopes(where, permissions, ["read", "invalidate"]);

        ensureValidRestrictions(
            where,
            restrict,
            field => field === "id" || restrictable(projection, field),
            "no scalar, reference or array of them"
        );

        for (const [path, permissions] of Object.entries(fieldPermissions)) {
            if (!fieldExists(projection, path)) {
                throw new Error(`${where} has permissions for the unknown field '${path}'`);
            }

            ensureValidScopes(`field '${path}' of ${where}`, permissions, ["read"]);
        }
    }
}

/** ensures the permissions of the queries, the rest of them is validated with the schema */
function ensureValidQueryPermissions(schema: DeploymentSchema) {
    for (const query of schema.queries ?? []) {
        const { restrict, unrestricted, exposedFields, ...permissions } = query.permissions ?? {};
        const where = `query '${query.name}'`;

        ensureValidScopes(where, permissions, ["read"]);
        ensureValidExposedFields(where, exposedFields, schema);
        ensureValidRestrictions(
            where,
            restrict,
            // used unquoted in the sql, and only scalars can be compared
            field => /^[A-Za-z_][A-Za-z0-9_]*$/.test(field) && isScalarColumn(query.result, field),
            "no column of its result"
        );

        if (unrestricted !== undefined && typeof unrestricted !== "boolean") {
            throw new Error(`${where}: \`unrestricted\` has to be true, or left out`);
        }

        if (restrict?.length) {
            if (unrestricted) {
                throw new Error(`${where} has both \`restrict\` and \`unrestricted\``);
            }
            continue;
        }

        // without scopes only superusers can run it, who are not restricted
        if (unrestricted || !permissions.read?.length) {
            continue;
        }

        const restricted = schema.projections.find(
            ({ name, permissions }) =>
                permissions?.restrict?.length && (query.projections as string[])?.includes(name)
        );

        if (restricted) {
            throw new Error(
                `${where} reads the restricted projection '${restricted.name}', whose \`restrict\` does not apply to queries - ` +
                    "please give the query its own `restrict`, or `unrestricted: true` if everyone with its `read` scopes may see all rows"
            );
        }
    }
}

/** a typo must not look like a decision */
function ensureValidExposedFields(where: string, exposed: unknown, schema: DeploymentSchema) {
    if (exposed === undefined) {
        return;
    }

    if (!Array.isArray(exposed)) {
        throw new Error(`${where} needs a list of fields for \`exposedFields\``);
    }

    const known = schema.projections.flatMap(({ name, permissions }) =>
        Object.keys(permissions?.fields ?? {}).map(path => `${name}.${path}`)
    );

    for (const field of exposed) {
        if (!known.includes(field as string)) {
            throw new Error(
                `${where} exposes '${String(field)}', which is no field with own permissions - use "projection.field"`
            );
        }
    }
}

function isScalarColumn(result: unknown, field: string) {
    return (
        typeof result === "object" &&
        result !== null &&
        Object.hasOwn(result, field) &&
        typeof (result as Record<string, unknown>)[field] === "string"
    );
}

function ensureValidRestrictions(
    where: string,
    restrict: unknown,
    isRestrictable: (field: string) => boolean,
    notRestrictable: string
) {
    if (restrict === undefined) {
        return;
    }

    if (!Array.isArray(restrict)) {
        throw new Error(`${where} needs a list of restrictions`);
    }

    for (const { claim, matchesField: field, ...other } of restrict) {
        if (typeof claim !== "string" || !claim || claim.split(".").some(key => !key)) {
            throw new Error(`${where} has a restriction without a valid claim path`);
        }

        if (Object.keys(other).length) {
            throw new Error(
                `${where} has a restriction with the unknown option '${Object.keys(other)[0]}'`
            );
        }

        if (typeof field !== "string" || !isRestrictable(field)) {
            throw new Error(
                `${where} is restricted by '${String(field)}', which is ${notRestrictable}`
            );
        }
    }
}

function restrictable(projection: Projection, field: string) {
    let type = Object.hasOwn(projection.fields, field) ? projection.fields[field] : undefined;

    if (type && typeof type !== "string" && "elementType" in type) {
        type = type.elementType;
    }

    return typeof type === "string" ? !isFileField(type) : !!type && "projection" in type;
}

function ensureValidScopes(where: string, permissions: object, allowed: string[]) {
    for (const [action, scopes] of Object.entries(permissions)) {
        if (!allowed.includes(action)) {
            throw new Error(`${where} has permissions for the unknown action '${action}'`);
        }

        if (
            scopes !== undefined &&
            (!Array.isArray(scopes) || scopes.some(s => typeof s !== "string" || !s))
        ) {
            throw new Error(`${where} needs a list of scope names for '${action}'`);
        }
    }
}

function fieldExists(projection: Projection, path: string) {
    let fields: Record<string, ProjectionField<string> | undefined> | undefined = projection.fields;

    return path.split(".").every(name => {
        if (!fields || !Object.hasOwn(fields, name)) {
            return false;
        }

        let field: ProjectionField<string> = fields[name]!;

        while (typeof field !== "string" && "elementType" in field) {
            field = field.elementType!;
        }

        fields = typeof field !== "string" && "data" in field ? field.data : undefined;
        return true;
    });
}
