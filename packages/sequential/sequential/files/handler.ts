import { randomUUID } from "node:crypto";
import { contextFromJwt, UnauthorizedError } from "@/sequential/auth/jwt";
import { fileS3Settings, fileSettings, jwtCookie } from "@/sequential/config";
import { assertValidTenantId } from "@/sequential/db/name";
import { isDatabaseDoesNotExistError, runInTransaction } from "@/sequential/db/postgres";
import { ensureTenant } from "@/sequential/events/tenant";
import { PermissionError } from "@/sequential/permissions";
import { deleteObject, getObject, putObject, S3Error, streamObject } from "@/sequential/s3";
import type { SubscriptionContext } from "@/sequential/subscription/handler";
import type { FileAccess } from "./access";
import {
    assertCanUpload,
    assertValidUpload,
    blobKey,
    FileError,
    filesFolder,
    scopesOf,
    storeFile,
    uploadFile,
} from "./store";
import { ensureFileTables, fileTablesExist } from "./tables";
import { verifyFileToken } from "./token";

/** below the 4.5 MB which Vercel accepts as the body of a request */
export const CHUNK_SIZE = 4 * 1024 * 1024;

interface Options {
    resolveContext?: (request: Request) => SubscriptionContext | Promise<SubscriptionContext>;
}

/**
 * Serves the files. The path ends with one of:
 *
 * - `GET embed/<token>` and `GET download/<token>`
 * - `POST upload?name=<name>&scope=<scope>`, or `&public=true`, with the content as body, for files up
 *   to CHUNK_SIZE
 * - `POST upload/chunked`, `PUT upload/chunked/<id>/<index>` and `POST upload/chunked/<id>/complete`,
 *   for larger ones
 */
export async function handleFiles(request: Request, options: Options = {}): Promise<Response> {
    const { pathname, searchParams } = new URL(request.url);
    const match = /\/(?:(embed|download)\/([^/]+)|upload(\/chunked(?:\/([^/]+)\/([^/]+))?)?)$/.exec(
        pathname
    );

    if (!match) {
        return errorResponse("not found", 404);
    }

    const [, kind, token, chunked, uploadId, step] = match;
    const method = kind ? "GET" : step !== undefined && step !== "complete" ? "PUT" : "POST";

    if (request.method !== method) {
        return errorResponse("method not allowed", 405);
    }

    if (kind) {
        return await serveFile(request, kind as "embed" | "download", token!, options);
    }

    // A form of another website can send a POST with the cookie of the user. These content types
    // make the browser ask for permission first, which other websites don't get.
    const contentType = chunked ? "application/json" : "application/octet-stream";
    if (method === "POST" && !hasContentType(request, contentType)) {
        return errorResponse(`the content type has to be '${contentType}'`, 415);
    }

    let context: SubscriptionContext;
    try {
        context = await (options.resolveContext?.(request) ?? contextFromJwt(request, jwtCookie()));
    } catch (error) {
        if (error instanceof UnauthorizedError) {
            return errorResponse("unauthorized", 401);
        }
        throw error;
    }

    const { tenantId, caller } = context;

    try {
        assertValidTenantId(tenantId);
        assertCanUpload(caller);

        if (!chunked) {
            const name = searchParams.get("name") ?? "";
            assertValidUpload(name, 0);
            const isPublic = searchParams.get("public");
            const access = {
                scopes: searchParams.has("scope") ? searchParams.getAll("scope") : undefined,
                public: isPublic === "true" ? true : (isPublic ?? undefined),
            };
            // before the body is read
            scopesOf(access);
            const data = await readBody(request, fileSettings().maxSizeBytes);
            const id = await uploadFile(tenantId, caller, {
                name,
                data,
                mimeType: searchParams.get("type") ?? undefined,
                ...(access as FileAccess),
            });
            return Response.json({ id });
        }

        if (uploadId === undefined) {
            return Response.json(await startUpload(tenantId, request));
        }

        if (step === "complete") {
            return Response.json({ id: await completeUpload(tenantId, uploadId) });
        }

        await storeChunk(tenantId, uploadId, step!, request);
        return new Response(null, { status: 204 });
    } catch (error) {
        if (error instanceof FileError) {
            return errorResponse(error.message, error.status);
        }
        if (error instanceof PermissionError) {
            return errorResponse(error.message, 403);
        }

        // may contain details of the database or the storage, which the client must not see
        console.error("file upload failed", error);
        return errorResponse("the upload failed", 500);
    }
}

const errorResponse = (error: string, status: number) => Response.json({ error }, { status });

const hasContentType = (request: Request, type: string) =>
    request.headers.get("content-type")?.split(";")[0]!.trim().toLowerCase() === type;

/** stops reading as soon as the body is larger than allowed, whatever its headers say */
async function readBody(request: Request, maxBytes: number) {
    const chunks: Uint8Array[] = [];
    let size = 0;

    for await (const chunk of (request.body ?? []) as AsyncIterable<Uint8Array>) {
        size += chunk.byteLength;

        if (size > maxBytes) {
            throw new FileError(`the request is larger than the allowed ${maxBytes} bytes`, 413);
        }

        chunks.push(chunk);
    }

    return new Uint8Array(Buffer.concat(chunks));
}

const chunkKey = (tenantId: string, uploadId: string, index: number) =>
    `${filesFolder(tenantId)}uploads/${uploadId}/${index}`;

export const chunkCount = (size: number) => Math.ceil(size / CHUNK_SIZE);

async function startUpload(tenantId: string, request: Request) {
    let body: {
        name?: unknown;
        size?: unknown;
        mimeType?: unknown;
        scopes?: unknown;
        public?: unknown;
    } | null;
    try {
        body = JSON.parse(new TextDecoder().decode(await readBody(request, 10_000))) as typeof body;
    } catch (error) {
        if (error instanceof FileError) {
            throw error;
        }
        throw new FileError("the body has to be JSON", 400);
    }

    const size = body?.size;
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) {
        throw new FileError("the body needs the size of the file in bytes", 400);
    }
    assertValidUpload(body!.name, size);
    const scopes = scopesOf(body!);

    // fails now instead of after all chunks were sent
    fileS3Settings();

    await ensureTenant(tenantId);
    const uploadId = randomUUID();

    await runInTransaction(`s_${tenantId}`, async db => {
        await ensureFileTables(db);
        await db.query(
            /* sql */ `INSERT INTO sequential_file_upload (id, name, mime_type, scopes, size) VALUES ($1, $2, $3, $4, $5);`,
            [
                uploadId,
                body!.name,
                typeof body!.mimeType === "string" ? body!.mimeType : null,
                scopes,
                size,
            ]
        );
    });

    return { uploadId, chunkSize: CHUNK_SIZE };
}

/** only finds the uploads of the tenant of the caller, they are in its database */
async function getUpload(tenantId: string, uploadId: string) {
    const row = await inTenant(tenantId, async db => {
        const result = await db.query(
            /* sql */ `SELECT name, mime_type, scopes, size FROM sequential_file_upload WHERE id = $1;`,
            [uploadId]
        );
        return result.rows[0];
    });

    if (!row) {
        throw new FileError("unknown upload", 404);
    }

    return {
        name: row.name as string,
        mimeType: row.mime_type as string | null,
        scopes: row.scopes as string[],
        size: Number(row.size),
    };
}

/** undefined if the tenant never had a file */
async function inTenant<Result>(
    tenantId: string,
    run: (db: Parameters<Parameters<typeof runInTransaction>[1]>[0]) => Promise<Result>
) {
    try {
        return await runInTransaction(`s_${tenantId}`, async db =>
            (await fileTablesExist(db)) ? await run(db) : undefined
        );
    } catch (error) {
        if (isDatabaseDoesNotExistError(error)) {
            return undefined;
        }
        throw error;
    }
}

async function storeChunk(tenantId: string, uploadId: string, step: string, request: Request) {
    const upload = await getUpload(tenantId, uploadId);
    const count = chunkCount(upload.size);
    const index = /^\d+$/.test(step) ? Number(step) : NaN;

    if (!(index >= 0 && index < count)) {
        throw new FileError(`the chunk has to be a number from 0 to ${count - 1}`, 400);
    }

    const expected = Math.min(CHUNK_SIZE, upload.size - index * CHUNK_SIZE);
    const data = await readBody(request, expected);

    if (data.byteLength !== expected) {
        throw new FileError(`chunk ${index} has to have ${expected} bytes`, 400);
    }

    await putObject(
        fileS3Settings(),
        chunkKey(tenantId, uploadId, index),
        data,
        "application/octet-stream"
    );
}

async function completeUpload(tenantId: string, uploadId: string) {
    const upload = await getUpload(tenantId, uploadId);
    const settings = fileS3Settings();
    const data = new Uint8Array(upload.size);
    const count = chunkCount(upload.size);

    for (let index = 0; index < count; index++) {
        try {
            data.set(
                await getObject(settings, chunkKey(tenantId, uploadId, index)),
                index * CHUNK_SIZE
            );
        } catch (error) {
            if (error instanceof S3Error && error.status === 404) {
                throw new FileError(`chunk ${index} was not uploaded`, 409);
            }
            throw error;
        }
    }

    const id = await storeFile(tenantId, upload.name, data, upload.mimeType, upload.scopes);

    // the file is stored. What cannot be removed now is removed by the cleanup
    try {
        await deleteUpload(tenantId, uploadId, upload.size);
    } catch (error) {
        console.error(`the chunks of upload ${uploadId} could not be removed yet`, error);
    }

    return id;
}

/** the chunks first: as long as the row exists, the cleanup tries again */
export async function deleteUpload(tenantId: string, uploadId: string, size: number) {
    for (let index = 0; index < chunkCount(size); index++) {
        await deleteObject(fileS3Settings(), chunkKey(tenantId, uploadId, index));
    }

    await runInTransaction(`s_${tenantId}`, db =>
        db.query(/* sql */ `DELETE FROM sequential_file_upload WHERE id = $1;`, [uploadId])
    );
}

/** the response which denies the request, or null if its caller may see a file with these scopes */
async function denyView(request: Request, tenantId: string, scopes: string[], options: Options) {
    let context: SubscriptionContext;
    try {
        context = await (options.resolveContext?.(request) ??
            contextFromJwt(viewRequest(request), jwtCookie()));
    } catch (error) {
        if (error instanceof UnauthorizedError) {
            return errorResponse("unauthorized", 401);
        }
        throw error;
    }

    const { caller } = context;
    const allowed =
        context.tenantId === tenantId &&
        (caller.superuser || scopes.some(scope => caller.scopes?.includes(scope)));

    return allowed ? null : errorResponse("not allowed to see this file", 403);
}

/**
 * The request with the JWT of its `jwt` query param as its `Authorization` header, for where neither
 * headers nor cookies can be sent. So the header wins, then the param, then the cookie.
 */
function viewRequest(request: Request) {
    const param = new URL(request.url).searchParams.get("jwt");
    const authorization = request.headers.get("authorization") ?? (param && `Bearer ${param}`);

    const headers = new Headers(request.headers);
    if (authorization) {
        headers.set("authorization", authorization);
    }

    return new Request(request.url, { headers });
}

async function serveFile(
    request: Request,
    kind: "embed" | "download",
    token: string,
    options: Options
) {
    const granted = verifyFileToken(token);
    if (!granted) {
        return errorResponse("not found", 404);
    }

    const file = await inTenant(granted.tenantId, async db => {
        const result = await db.query(
            /* sql */ `SELECT hash, size, name, mime_type, scopes FROM sequential_file WHERE id = $1;`,
            [granted.id]
        );
        return result.rows[0];
    });

    if (!file) {
        return errorResponse("not found", 404);
    }

    const scopes = file.scopes as string[];
    if (scopes.length) {
        const denied = await denyView(request, granted.tenantId, scopes, options);
        if (denied) {
            return denied;
        }
    }

    const mimeType = file.mime_type as string;
    if (kind === "embed" && !/^(image|video|audio)\//.test(mimeType)) {
        return errorResponse(`files of the type '${mimeType}' can only be downloaded`, 415);
    }

    // browsers seek in videos with ranges, Safari does not play them without
    const range = request.headers.get("range") ?? undefined;

    let stored: Response;
    try {
        stored = await streamObject(
            fileS3Settings(),
            blobKey(granted.tenantId, file.hash as string, Number(file.size)),
            {
                range: range && /^bytes=(\d+-\d*|-\d+)$/.test(range) ? range : undefined,
                signal: request.signal,
            }
        );
    } catch (error) {
        if (error instanceof S3Error && error.status === 416) {
            return new Response(null, {
                status: 416,
                headers: { "Content-Range": `bytes */${file.size}` },
            });
        }

        console.error(`file ${granted.id} could not be read from the storage`, error);
        return errorResponse(
            "the file could not be read",
            error instanceof S3Error && error.status === 404 ? 404 : 502
        );
    }

    const headers = new Headers({
        "Content-Type": mimeType,
        "Content-Disposition": disposition(kind, file.name as string),
        "Accept-Ranges": "bytes",
        // the content of an id never changes, but whether someone may see it can
        "Cache-Control": scopes.length
            ? "private, no-store"
            : "private, max-age=31536000, immutable",
        // the url can contain a JWT
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
        // uploads are served from the origin of the app: an svg must not run scripts there
        "Content-Security-Policy":
            "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox",
    });

    for (const header of ["content-length", "content-range"]) {
        const value = stored.headers.get(header);
        if (value) {
            headers.set(header, value);
        }
    }

    return new Response(stored.body, { status: stored.status, headers });
}

function disposition(kind: "embed" | "download", name: string) {
    const ascii = name.replace(/[^\x20-\x7e]|["\\%]/g, "_");
    const encoded = encodeURIComponent(name).replace(
        /['()*]/g,
        char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`
    );

    return `${kind === "embed" ? "inline" : "attachment"}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
