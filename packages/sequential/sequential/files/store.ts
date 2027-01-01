import { randomUUID } from "node:crypto";
import xxhash from "xxhash-wasm";
import type { Caller } from "@/schema/types/permission";
import { fileS3Settings, fileSettings } from "@/sequential/config";
import { assertValidTenantId } from "@/sequential/db/name";
import { lockSession, runWithSession } from "@/sequential/db/postgres";
import { ensureTenant } from "@/sequential/events/tenant";
import { PermissionError } from "@/sequential/permissions";
import { getObject, putObject, S3Error } from "@/sequential/s3";
import { fileAccessProblem, type FileAccess } from "./access";
import { readImageInfo } from "./measure";
import { ensureFileTables } from "./tables";

/** the upload is rejected because of what was sent, `status` is the one of an http response */
export class FileError extends Error {
    readonly status: number;

    constructor(message: string, status: number) {
        super(message);
        this.status = status;
    }
}

export type FileUpload = FileAccess & {
    /** the name of the file, e.g. "invoice.pdf" */
    name: string;
    data: Uint8Array | ArrayBuffer | Blob;
    /** images are recognized by their content, for other files this is used */
    mimeType?: string | undefined;
};

const hasher = xxhash();

/**
 * Everything of a tenant is below one folder, so that it can be removed as a whole. The archives of
 * its events are next to this one.
 */
export function filesFolder(tenantId: string) {
    return `${fileS3Settings().prefix}${tenantId}/files/`;
}

export function blobKey(tenantId: string, hash: string, size: number) {
    return `${filesFolder(tenantId)}${hash}-${size}`;
}

/** held while the content in S3, or whether it is needed, changes */
export function blobLockName(hash: string, size: number) {
    return `sequential_file:${hash}-${size}`;
}

export function assertCanUpload(caller: Caller) {
    const scopes = fileSettings().uploadScopes;

    if (!caller.superuser && !scopes.some(scope => caller.scopes?.includes(scope))) {
        throw new PermissionError("not allowed to upload files");
    }
}

export function assertValidUpload(name: unknown, size: number) {
    // oxlint-disable-next-line no-control-regex
    if (typeof name !== "string" || !name || name.length > 255 || /[\x00-\x1f\x7f]/.test(name)) {
        throw new FileError(
            "a file needs a name of at most 255 characters, without control characters",
            400
        );
    }

    if (size > fileSettings().maxSizeBytes) {
        throw new FileError(
            `the file is larger than the allowed ${fileSettings().maxSizeBytes} bytes`,
            413
        );
    }
}

/**
 * The scopes to store, none for a public file. Sorted and without duplicates, so that the same
 * scopes are the same file.
 */
export function scopesOf(access: { scopes?: unknown; public?: unknown }): string[] {
    const problem = fileAccessProblem(access);
    if (problem) {
        throw new FileError(problem, 400);
    }

    return [...new Set((access.scopes ?? []) as string[])].sort();
}

/** @returns the id of the file */
export async function uploadFile(tenantId: string, caller: Caller, file: FileUpload) {
    assertValidTenantId(tenantId);
    assertCanUpload(caller);

    assertValidUpload(file.name, file.data instanceof Blob ? file.data.size : file.data.byteLength);
    const scopes = scopesOf(file);

    const data = new Uint8Array(
        file.data instanceof Blob ? await file.data.arrayBuffer() : file.data
    );

    await ensureTenant(tenantId);
    return await storeFile(tenantId, file.name, data, file.mimeType, scopes);
}

/**
 * Stores the content once per tenant and returns the id of the file with this content, name, type
 * and scopes. The permissions and the size have to be checked before.
 */
export async function storeFile(
    tenantId: string,
    name: string,
    data: Uint8Array,
    declaredType: string | null | undefined,
    scopes: string[]
): Promise<string> {
    const image = readImageInfo(data);
    const mimeType = image?.mimeType ?? normalizeMimeType(declaredType);
    const hash = (await hasher).h64Raw(data).toString(16).padStart(16, "0");
    const size = data.byteLength;
    const settings = fileS3Settings();
    const key = blobKey(tenantId, hash, size);

    return await runWithSession(`s_${tenantId}`, async (client, transaction) => {
        await ensureFileTables(client);
        await lockSession(client, blobLockName(hash, size));

        const known = await client.query(
            /* sql */ `SELECT 1 FROM sequential_file WHERE hash = $1 AND size = $2 LIMIT 1;`,
            [hash, size]
        );
        const stored = known.rowCount ? await getIfExists(key) : null;

        // xxhash is fast, but not safe against files which are crafted to have the same hash
        if (stored && Buffer.compare(stored, data) !== 0) {
            throw new FileError("another file with the same hash is stored already", 409);
        }

        if (!stored) {
            // before the upload: if anything fails from here on, the cleanup finds the object
            await client.query(
                /* sql */ `INSERT INTO sequential_file_blob (hash, size) VALUES ($1, $2) ON CONFLICT DO NOTHING;`,
                [hash, size]
            );
            await putObject(settings, key, data, mimeType);
        }

        return await transaction(async () => {
            // a file which is uploaded again gets the full time to be referenced
            const result = await client.query(
                /* sql */ `INSERT INTO sequential_file (id, hash, size, name, mime_type, scopes, width, height)
                    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                    ON CONFLICT (hash, size, name, mime_type, scopes)
                    DO UPDATE SET unreferenced_since = now(), marked_at = NULL
                    RETURNING id;`,
                [
                    randomUUID(),
                    hash,
                    size,
                    name,
                    mimeType,
                    scopes,
                    image?.measurements?.width ?? null,
                    image?.measurements?.height ?? null,
                ]
            );
            await client.query(
                /* sql */ `DELETE FROM sequential_file_blob WHERE hash = $1 AND size = $2;`,
                [hash, size]
            );

            return result.rows[0]!.id as string;
        });
    });
}

async function getIfExists(key: string) {
    try {
        return await getObject(fileS3Settings(), key);
    } catch (error) {
        if (error instanceof S3Error && error.status === 404) {
            return null;
        }
        throw error;
    }
}

function normalizeMimeType(value: string | null | undefined) {
    const type = value?.split(";")[0]!.trim().toLowerCase();

    return type && type.length <= 255 && /^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/.test(type)
        ? type
        : "application/octet-stream";
}
