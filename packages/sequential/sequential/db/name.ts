/**
 * The name of a database on the server. The tests set a prefix, so that they can share a Postgres
 * with local development without touching its data.
 */
export function databaseName(name: string) {
    const { sequentialDatabasePrefix = "" } = globalThis as { sequentialDatabasePrefix?: string };
    return `${sequentialDatabasePrefix}${name}`;
}

export const isValidTenantId = (tenantId: string) => /^[a-zA-Z0-9_-]{1,60}$/.test(tenantId);

export function assertValidTenantId(tenantId: string) {
    if (!isValidTenantId(tenantId)) {
        throw new Error(
            `invalid tenant id '${tenantId}' - use at most 60 alphanumeric characters, '_' or '-'`
        );
    }
}
