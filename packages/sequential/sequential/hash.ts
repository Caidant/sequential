import xxhash from "xxhash-wasm";

const hasherPromise = xxhash();

export async function hashContent(input: string) {
    const hasher = await hasherPromise;
    return hasher.h64ToString(input);
}

export async function verifyContentHash(hash: string, input: string) {
    return hash === (await hashContent(input));
}
