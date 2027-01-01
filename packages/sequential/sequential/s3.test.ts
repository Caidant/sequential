import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import type { S3Settings } from "@/sequential/config";
import { deleteObject, getObject, putObject, S3Error, streamObject } from "./s3";

// The other tests use an S3 which accepts everything. These run against the one of `compose.yaml`,
// which verifies the signatures of the requests.

const settings: S3Settings = {
    bucket: "sequential",
    region: "us-east-1",
    accessKeyId: "sequential",
    secretAccessKey: "change-me",
    endpoint: process.env.TEST_S3_ENDPOINT,
    prefix: "",
};
const folder = `tests/${randomUUID()}/`;
const keys: string[] = [];

async function put(name: string, text: string) {
    const key = folder + name;
    keys.push(key);
    await putObject(settings, key, new TextEncoder().encode(text), "text/plain");
    return key;
}

const text = (data: Uint8Array) => new TextDecoder().decode(data);
const statusOf = (request: Promise<unknown>) =>
    request.then(
        () => "succeeded",
        (error: unknown) => (error instanceof S3Error ? error.status : error)
    );

describe("a real S3", () => {
    afterAll(async () => {
        await Promise.all(keys.map(key => deleteObject(settings, key)));
    });

    it("stores, replaces and returns objects", async () => {
        const key = await put("object", "first");
        expect(text(await getObject(settings, key))).toBe("first");

        await put("object", "second");
        expect(text(await getObject(settings, key))).toBe("second");
    });

    it("accepts the signature of keys with special characters", async () => {
        const key = await put("a b/ü+&=(1)'*!.txt", "special");

        expect(text(await getObject(settings, key))).toBe("special");
    });

    // archives are read in parts
    it("returns a range of an object", async () => {
        const key = await put("range", "0123456789");

        expect(text(await getObject(settings, key, "bytes=2-4"))).toBe("234");
    });

    it("streams an object, also a range", async () => {
        const key = await put("stream", "0123456789");
        const { signal } = new AbortController();

        const full = await streamObject(settings, key, { signal });
        expect(await full.text()).toBe("0123456789");

        const part = await streamObject(settings, key, { signal, range: "bytes=7-" });
        expect(part.status).toBe(206);
        expect(part.headers.get("content-range")).toBe("bytes 7-9/10");
        expect(await part.text()).toBe("789");
    });

    it("deletes objects, also ones which do not exist", async () => {
        const key = await put("deleted", "x");

        await deleteObject(settings, key);
        expect(await statusOf(getObject(settings, key))).toBe(404);
        await deleteObject(settings, key);
    });

    it("rejects a wrong secret", async () => {
        const key = await put("secret", "x");
        const wrong = { ...settings, secretAccessKey: "wrong" };

        expect(await statusOf(getObject(wrong, key))).toBe(403);
    });
});
