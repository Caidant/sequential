import type { PoolClient } from "pg";
import type { FileData } from "@/schema/types/file";
import type { ProjectionField } from "@/schema/types/projection";
import { fileSettings } from "@/sequential/config";
import { databaseName } from "@/sequential/db/name";
import { isFileField } from "@/sequential/schema";
import type { Projection } from "@/sequential/types";
import { fileTablesExist } from "./tables";
import { fileToken } from "./token";

type Data = Record<string, unknown>;
type Fields = Record<string, ProjectionField<string> | undefined>;

/** calls `replace` for every file id in the values and puts its result in place of the id */
function replaceFileIds(values: Data, fields: Fields, replace: (id: string) => unknown) {
    const replaceValue = (value: unknown, field: ProjectionField<string>): unknown => {
        if (value === null || value === undefined) {
            return value;
        }

        if (isFileField(field)) {
            return replace(String(value as string));
        }

        if (typeof field === "string" || "projection" in field) {
            return value;
        }

        if ("elementType" in field) {
            return (value as unknown[]).map(element => replaceValue(element, field.elementType!));
        }

        return replaceFields(value as Data, field.data!);
    };

    const replaceFields = (object: Data, objectFields: Fields) => {
        const result = { ...object };

        for (const [name, field] of Object.entries(objectFields)) {
            if (field && Object.hasOwn(result, name)) {
                result[name] = replaceValue(result[name], field);
            }
        }

        return result;
    };

    return replaceFields(values, fields);
}

/**
 * Collects the records of a read, to replace the file ids in them with the files. All files of a
 * read are looked up at once, also the ones of included records.
 */
export function fileResolver() {
    const records: { fields: Fields; data: Data }[] = [];
    const ids = new Set<string>();

    return {
        add: (projection: Projection, data: Data) => {
            records.push({ fields: projection.fields, data });
            replaceFileIds(data, projection.fields, id => ids.add(id));
        },
        /** changes the data of the added records */
        resolve: async (db: PoolClient) => {
            if (!ids.size) {
                return;
            }

            const files = await loadFiles(db, [...ids]);

            for (const { fields, data } of records) {
                Object.assign(
                    data,
                    replaceFileIds(data, fields, id => files.get(id) ?? null)
                );
            }
        },
    };
}

async function loadFiles(db: PoolClient, ids: string[]) {
    const files = new Map<string, FileData>();

    // nothing was ever uploaded for the tenant
    if (!(await fileTablesExist(db))) {
        return files;
    }

    const result = await db.query(
        /* sql */ `SELECT id, name, mime_type, scopes, size, width, height, current_database() AS db
            FROM sequential_file WHERE id = ANY($1::varchar[]);`,
        [ids]
    );

    for (const row of result.rows) {
        // reads of a command only have its connection, the database tells the tenant
        const tenantId = (row.db as string).slice(databaseName("s_").length);
        const path = fileToken(tenantId, row.id as string);
        const { url } = fileSettings();

        files.set(row.id as string, {
            id: row.id as string,
            name: row.name as string,
            mimeType: row.mime_type as string,
            size: Number(row.size),
            scopes: row.scopes as string[],
            ...(row.width !== null && row.height !== null
                ? { measurements: { width: row.width as number, height: row.height as number } }
                : {}),
            url: `${url}/embed/${path}`,
            downloadUrl: `${url}/download/${path}`,
        });
    }

    return files;
}
