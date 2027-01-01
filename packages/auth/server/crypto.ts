import {
    createCipheriv,
    createDecipheriv,
    createHmac,
    hkdfSync,
    randomBytes,
    scrypt,
    timingSafeEqual,
} from "node:crypto";

/**
 * Every use of `secret` gets a key of its own, derived with HKDF. A value which was made for one
 * purpose is worthless for every other.
 */
export type KeyPurpose =
    | "password-pepper"
    | "totp-encryption"
    | "session-token"
    | "recovery-code"
    | "identity"
    | "rate-limit"
    | `token:${string}`;

const keyCache = new Map<string, Uint8Array>();

export function deriveKey(secret: string, purpose: KeyPurpose) {
    const cacheKey = `${purpose}\0${secret}`;
    let key = keyCache.get(cacheKey);

    if (!key) {
        key = new Uint8Array(hkdfSync("sha256", secret, "sequential-auth", purpose, 32));
        keyCache.set(cacheKey, key);
    }

    return key;
}

/** a keyed hash of the parts, which cannot be confused with the hash of other parts */
export function keyedHash(secret: string, purpose: KeyPurpose, ...parts: string[]) {
    return createHmac("sha256", deriveKey(secret, purpose))
        .update(JSON.stringify(parts))
        .digest("base64url");
}

export function safeEqual(a: string, b: string) {
    const left = Buffer.from(a);
    const right = Buffer.from(b);

    return left.length === right.length && timingSafeEqual(left, right);
}

export function randomToken(bytes = 32) {
    return randomBytes(bytes).toString("base64url");
}

// one of the parameter sets which OWASP recommends for scrypt, with 32 MiB of memory
const SCRYPT = { N: 2 ** 15, r: 8, p: 3 };

function derive(
    password: Uint8Array,
    salt: Uint8Array,
    { N, r, p }: typeof SCRYPT
): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        scrypt(password, salt, 32, { N, r, p, maxmem: 256 * N * r }, (error, key) =>
            error ? reject(error) : resolve(key)
        );
    });
}

const peppered = (secret: string, password: string) =>
    createHmac("sha256", deriveKey(secret, "password-pepper"))
        .update(password.normalize("NFKC"))
        .digest();

/** the parameters are part of the hash, so that they can be raised later */
export async function hashPassword(secret: string, password: string) {
    const salt = randomBytes(16);
    const hash = await derive(peppered(secret, password), salt, SCRYPT);

    return [
        "scrypt",
        SCRYPT.N,
        SCRYPT.r,
        SCRYPT.p,
        salt.toString("base64url"),
        hash.toString("base64url"),
    ].join(":");
}

let dummyHash: Promise<string> | undefined;

/**
 * Whether the password matches the hash. Without a hash it takes as long and is false, so that
 * the duration does not tell whether there is a user with a password.
 */
export async function verifyPassword(secret: string, password: string, stored: string | null) {
    const value = stored || (await (dummyHash ??= hashPassword(secret, randomToken())));
    const [algorithm, N, r, p, salt, expected] = value.split(":");

    if (algorithm !== "scrypt" || !N || !r || !p || !salt || !expected) {
        return false;
    }

    const actual = await derive(peppered(secret, password), Buffer.from(salt, "base64url"), {
        N: Number(N),
        r: Number(r),
        p: Number(p),
    });

    return safeEqual(actual.toString("base64url"), expected) && !!stored;
}

/** AES-256-GCM. The context is authenticated: the value can only be decrypted with the same */
export function encryptSecret(secret: string, plain: string, context: string[]) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", deriveKey(secret, "totp-encryption"), iv);
    cipher.setAAD(Buffer.from(JSON.stringify(context)));
    const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);

    return ["v1", iv, cipher.getAuthTag(), data]
        .map(part => (typeof part === "string" ? part : part.toString("base64url")))
        .join(":");
}

export function decryptSecret(secret: string, encrypted: string, context: string[]) {
    const [version, iv, tag, data] = encrypted.split(":");

    if (version !== "v1" || !iv || !tag || data === undefined) {
        throw new Error("unable to decrypt a stored secret, it has an unknown format");
    }

    const decipher = createDecipheriv(
        "aes-256-gcm",
        deriveKey(secret, "totp-encryption"),
        Buffer.from(iv, "base64url"),
        { authTagLength: 16 }
    );
    decipher.setAAD(Buffer.from(JSON.stringify(context)));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));

    return Buffer.concat([
        decipher.update(Buffer.from(data, "base64url")),
        decipher.final(),
    ]).toString("utf8");
}
