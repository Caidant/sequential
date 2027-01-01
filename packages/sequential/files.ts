// For the browser: uploads files to the route of sequential, without any of the server code.
import { fileAccessProblem, type FileAccess } from "./sequential/files/access";

export type UploadFileOptions = FileAccess & {
    /** where the route of the files is served */
    url?: string;
    /** e.g. `{ Authorization: "Bearer …" }`, if the token is not in the cookie */
    headers?: Record<string, string>;
    /** the name of the file, default is the one of the `File` */
    name?: string;
    signal?: AbortSignal;
    /** called with the part which was sent, from 0 to 1 */
    onProgress?: (progress: number) => void;
};

/** as large as the chunks of the server, smaller files are sent in one request */
const CHUNK_SIZE = 4 * 1024 * 1024;

/**
 * Uploads a file and resolves with its id, to be published in an event. Large files are sent in
 * several requests, so that they are not limited by the body size the host accepts.
 *
 * The options have to say who can see the file: `scopes` or `public: true`.
 */
export async function uploadFile(file: Blob, options: UploadFileOptions): Promise<string> {
    const problem = fileAccessProblem(options);
    if (problem) {
        throw new Error(problem);
    }

    const base = `${(options.url ?? "/.well-known/sequential/files").replace(/\/+$/, "")}/upload`;
    const name = options.name ?? (file as File).name ?? "file";

    const send = async (url: string, method: string, contentType: string, body: BodyInit) => {
        const response = await fetch(url, {
            method,
            headers: { ...options.headers, "Content-Type": contentType },
            body,
            signal: options.signal ?? null,
        });

        if (!response.ok) {
            const error = (await response.json().catch(() => null)) as { error?: string } | null;
            throw new Error(error?.error ?? `the upload failed with status ${response.status}`);
        }

        return response;
    };

    if (file.size <= CHUNK_SIZE) {
        const params = new URLSearchParams({ name, ...(file.type ? { type: file.type } : {}) });
        for (const scope of options.scopes ?? []) {
            params.append("scope", scope);
        }
        if (options.public) {
            params.set("public", "true");
        }
        const response = await send(`${base}?${params}`, "POST", "application/octet-stream", file);
        options.onProgress?.(1);

        return ((await response.json()) as { id: string }).id;
    }

    const started = await send(
        `${base}/chunked`,
        "POST",
        "application/json",
        JSON.stringify({
            name,
            size: file.size,
            mimeType: file.type || undefined,
            scopes: options.scopes,
            public: options.public,
        })
    );
    const { uploadId, chunkSize } = (await started.json()) as {
        uploadId: string;
        chunkSize: number;
    };
    const upload = `${base}/chunked/${encodeURIComponent(uploadId)}`;

    for (let index = 0, sent = 0; sent < file.size; index++) {
        const chunk = file.slice(sent, sent + chunkSize);
        await send(`${upload}/${index}`, "PUT", "application/octet-stream", chunk);
        sent += chunk.size;
        options.onProgress?.(sent / file.size);
    }

    const completed = await send(`${upload}/complete`, "POST", "application/json", "{}");
    return ((await completed.json()) as { id: string }).id;
}
