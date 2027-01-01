import { AwsClient } from "aws4fetch";
import type { S3Settings } from "@/sequential/config";

const REQUEST_TIMEOUT_MS = 60_000;

export class S3Error extends Error {
    readonly status: number;

    constructor(message: string, status: number) {
        super(message);
        this.status = status;
    }
}

function objectUrl({ bucket, region, endpoint }: S3Settings, key: string) {
    const base = endpoint
        ? `${endpoint.replace(/\/+$/, "")}/${bucket}`
        : `https://${bucket}.s3.${region}.amazonaws.com`;

    return `${base}/${key.split("/").map(encodeURIComponent).join("/")}`;
}

async function request(settings: S3Settings, key: string, init: RequestInit) {
    const { accessKeyId, secretAccessKey, region } = settings;
    const client = new AwsClient({
        accessKeyId,
        secretAccessKey,
        region,
        service: "s3",
        retries: 2,
    });
    const response = await client.fetch(objectUrl(settings, key), {
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        ...init,
    });

    if (!response.ok) {
        const body = await response.text();
        throw new S3Error(
            `S3 ${init.method} of '${key}' returned status ${response.status}: ${body.slice(0, 500)}`,
            response.status
        );
    }

    return response;
}

export async function putObject(
    settings: S3Settings,
    key: string,
    body: Uint8Array,
    contentType: string
) {
    await request(settings, key, {
        method: "PUT",
        body: body as Uint8Array<ArrayBuffer>,
        headers: { "content-type": contentType },
    });
}

/** `range` is the bytes to read, like "bytes=0-99" */
export async function getObject(settings: S3Settings, key: string, range?: string) {
    const response = await request(settings, key, {
        method: "GET",
        headers: range ? { range } : {},
    });
    return new Uint8Array(await response.arrayBuffer());
}

/** succeeds if the object does not exist (anymore) */
export async function deleteObject(settings: S3Settings, key: string) {
    try {
        await request(settings, key, { method: "DELETE" });
    } catch (error) {
        if (!(error instanceof S3Error) || error.status !== 404) {
            throw error;
        }
    }
}

/**
 * The response of the storage, with its body still to be read. The timeout only applies until the
 * response starts, as a large file can take long to reach a slow client.
 */
export async function streamObject(
    settings: S3Settings,
    key: string,
    options: { range?: string | undefined; signal: AbortSignal }
) {
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), REQUEST_TIMEOUT_MS);

    try {
        return await request(settings, key, {
            method: "GET",
            signal: AbortSignal.any([timeout.signal, options.signal]),
            headers: options.range ? { range: options.range } : {},
        });
    } finally {
        clearTimeout(timer);
    }
}
