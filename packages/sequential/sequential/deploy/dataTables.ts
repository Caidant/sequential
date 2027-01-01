import type { PoolClient } from "pg";
import type { ScalarName } from "@/schema/types/base";
import type { ProjectionField } from "@/schema/types/projection";
import { ensureArchiveTables } from "@/sequential/archive/tables";
import { runInTransaction } from "@/sequential/db/postgres";
import { createTrackingTable } from "@/sequential/gdpr/tracking";
import { createHistoryTable } from "@/sequential/history/history";
import { isJsonbBackedField, isNullable } from "@/sequential/schema";
import type { DeploymentSchema } from "@/sequential/types";

export async function createDataTables(db: PoolClient, schema: DeploymentSchema) {
    const tenants = await getTenants(db);

    for (const projection of schema.projections) {
        for (const tenantId of tenants) {
            await runInTransaction(`s_${tenantId}`, async tenantDb => {
                await createEventsTable(tenantDb);
                await createDataTableForProjection(projection, tenantDb);
            });
        }
    }
}

async function getTenants(db: PoolClient) {
    const result = await db.query(/* sql */ `SELECT id FROM tenant;`);
    return result.rows.map(row => row.id as string);
}

export async function createEventsTable(tenantDb: PoolClient) {
    await tenantDb.query(/* sql */ `CREATE TABLE IF NOT EXISTS event (
        serial BIGSERIAL PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        payload JSONB NOT NULL,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );`);
    // how far the deployment workflow has applied the events to each table
    await tenantDb.query(/* sql */ `CREATE TABLE IF NOT EXISTS projection_progress (
        data_table_name VARCHAR(255) PRIMARY KEY,
        serial BIGINT NOT NULL
    );`);
    await createTrackingTable(tenantDb);
    await createHistoryTable(tenantDb);
    await ensureArchiveTables(tenantDb);
}

export async function createDataTableForProjection(
    projection: Omit<DeploymentSchema["projections"][number], "logic">,
    tenantDb: PoolClient
) {
    const tableName = projection.dataTableName;
    const fields = projection.fields as Record<string, ProjectionField<string>>;

    const hasReservedFieldName = Object.keys(fields).some(
        fieldName => fieldName.toLowerCase() === "last_serial"
    );

    if (hasReservedFieldName) {
        throw new Error(
            `Field name 'last_serial' is reserved in projection ${projection.name} (${tableName} (case-insensitive))`
        );
    }

    const fieldDefinitions = Object.entries(fields).map(([fieldName, fieldType]) => {
        let isNull = isNullable(fieldType);
        let sqlType: string = "JSONB";

        if (typeof fieldType === "string") {
            const fieldTypeParts = fieldType.split("|");

            switch (fieldTypeParts[0] as ScalarName | "File") {
                case "File":
                case "ID":
                    sqlType = "VARCHAR(255)";
                    break;
                case "String":
                    sqlType = "TEXT";
                    break;
                case "Int":
                    sqlType = "BIGINT";
                    break;
                case "Float":
                    sqlType = "NUMERIC";
                    break;
                case "Boolean":
                    sqlType = "BOOLEAN";
                    break;
                default:
                    throw new Error(`Unsupported field type: ${fieldType}`);
            }
        } else if (
            typeof fieldType === "object" &&
            fieldType !== null &&
            !Array.isArray(fieldType) &&
            "projection" in fieldType
        ) {
            // Reference field: store only the referenced ID
            sqlType = "VARCHAR(255)";
        } else if (
            typeof fieldType === "object" &&
            fieldType !== null &&
            !Array.isArray(fieldType) &&
            "elementType" in fieldType
        ) {
            // Array field
            sqlType = "JSONB";
        }

        return `${fieldName} ${sqlType}${isNull ? "" : " NOT NULL"}`;
    });

    const columnDefinitions = [
        "id VARCHAR(255) PRIMARY KEY",
        ...fieldDefinitions,
        "last_serial BIGINT NOT NULL DEFAULT 0",
    ];

    await tenantDb.query(
        `CREATE TABLE IF NOT EXISTS ${tableName} (${columnDefinitions.join(", ")});`
    );

    for (const index of projection.index ?? []) {
        const indexFields = (Array.isArray(index) ? index : [index])
            .filter(fieldName => fieldName.toLowerCase() != "id")
            .map(fieldName => String(fieldName));

        for (const indexField of indexFields) {
            if (!(indexField in fields)) {
                throw new Error(
                    `Index field '${indexField}' does not exist on projection '${projection.name}'`
                );
            }
        }

        const hasObjectOrArrayField = indexFields.some(indexField => {
            return isJsonbBackedField(fields[indexField]!);
        });

        if (hasObjectOrArrayField) {
            if (indexFields.length !== 1) {
                throw new Error(
                    `Composite index '${indexFields.join(",")}' on projection '${projection.name}' includes object/array fields. Use a single-field index for JSONB GIN indexes.`
                );
            }

            const indexName = `${tableName}_${indexFields[0]}_gin_idx`;

            await createIndexIfMissing(
                tenantDb,
                indexName,
                `${tableName} USING GIN (${indexFields[0]})`
            );

            continue;
        }

        const indexName = `${tableName}_${indexFields.join("_")}_idx`;
        const indexColumns = indexFields.join(", ");

        if (indexFields.length === 0) {
            return;
        }

        await createIndexIfMissing(tenantDb, indexName, `${tableName} (${indexColumns})`);
    }
}

async function createIndexIfMissing(tenantDb: PoolClient, name: string, target: string) {
    const result = await tenantDb.query(/* sql */ `SELECT to_regclass($1) AS name;`, [name]);

    // even "IF NOT EXISTS" locks the table, which would stall publishes and their webhooks
    if (!result.rows[0]!.name) {
        await tenantDb.query(`CREATE INDEX IF NOT EXISTS ${name} ON ${target};`);
    }
}
