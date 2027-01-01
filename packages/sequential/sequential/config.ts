import { currentConfig as current } from "@/sequential/configStore";
import type { SequentialConfig } from "@/sequential/configTypes";

export { withConfig } from "@/sequential/configStore";

// Settings only come from the config of `newSequential`, environment variables are read by the
// project which uses it. They are checked when they are needed, so that e.g. a build works without.

const DEV_DATABASE_URL = "postgresql://postgres:change-me@localhost:5432";

export function databaseUrl() {
    const url =
        current().database?.url ||
        (process.env.NODE_ENV === "development" ? DEV_DATABASE_URL : undefined);

    if (!url) {
        throw new Error("the config `database.url` is required");
    }

    return url;
}

/** null if redis is not configured */
export function redisSettings() {
    const { url, token } = current().redis ?? {};
    return url ? { url, token: token || undefined } : null;
}

/** as long as a sha256 hash. What is signed with shorter ones allows to guess them */
const MIN_SECRET_LENGTH = 32;

function assertLongEnough(path: string, secret: string) {
    if (secret.length < MIN_SECRET_LENGTH) {
        throw new Error(
            `the config \`${path}\` has to be at least ${MIN_SECRET_LENGTH} characters long`
        );
    }
}

const SECRETS = ["deploy", "webhook", "cron", "files"] as const;

/** undefined if it is not configured */
function secretOf(key: (typeof SECRETS)[number]) {
    const secret = current().secrets?.[key];

    if (!secret) {
        return undefined;
    }

    assertLongEnough(`secrets.${key}`, secret);
    return secret;
}

/** for the start of a deployment, all others only find out when a secret is needed */
export function assertValidSecrets() {
    SECRETS.forEach(secretOf);

    const jwtSecret = current().auth?.jwtSecret;
    if (jwtSecret) {
        assertLongEnough("auth.jwtSecret", jwtSecret);
    }
}

export function jwtKeys() {
    const auth = current().auth;
    const keys = { secret: auth?.jwtSecret || undefined, jwksUrl: auth?.jwksUrl || undefined };

    if (!keys.secret && !keys.jwksUrl) {
        throw new Error("the config `auth.jwtSecret` or `auth.jwksUrl` is required");
    }

    if (keys.secret) {
        assertLongEnough("auth.jwtSecret", keys.secret);
    }

    return { ...keys, issuer: expectedClaim("issuer"), audience: expectedClaim("audience") };
}

/** undefined if it is not configured, and so not checked */
function expectedClaim(key: "issuer" | "audience") {
    const auth = current().auth;

    if (!auth || !(key in auth)) {
        return undefined;
    }

    const values = [auth[key]].flat() as unknown[];

    // e.g. of a missing environment variable, which must not turn the check off
    if (!values.length || !values.every(value => typeof value === "string" && value)) {
        throw new Error(
            `the config \`auth.${key}\` is empty, remove it if it is not to be checked`
        );
    }

    return values as string[];
}

export function liveLimits() {
    const limits = current().limits ?? {};
    const positive = (key: "liveReadRows" | "liveReadsPerUser", fallback: number) => {
        const value = limits[key] ?? fallback;

        if (!Number.isSafeInteger(value) || value <= 0) {
            throw new Error(
                `the config \`limits.${key}\` has to be a positive integer, but is '${value}'`
            );
        }

        return value;
    };

    return {
        rows: positive("liveReadRows", 10_000),
        readsPerUser: positive("liveReadsPerUser", 200),
    };
}

export function jwtCookie() {
    return current().auth?.cookie;
}

export function deploySecret() {
    const secret = secretOf("deploy");

    if (!secret) {
        throw new Error("the config `secrets.deploy` is required");
    }

    return secret;
}

/** the secrets which may call the cleanup and the archiving */
export function cleanupSecrets() {
    const secrets = [secretOf("deploy"), secretOf("cron")].filter(secret => secret !== undefined);

    if (!secrets.length) {
        throw new Error("the config `secrets.deploy` or `secrets.cron` is required");
    }

    return secrets;
}

export function webhookSecret() {
    const secret = secretOf("webhook");

    if (!secret) {
        throw new Error("the config `secrets.webhook` is required");
    }

    return secret;
}

export function deploymentId() {
    const id = current().deployments?.id;

    if (!id) {
        throw new Error("the config `deployments.id` is required");
    }

    return id;
}

/** null if deployments are not rolled back automatically */
export function deploymentMaxAgeSeconds() {
    const hours = current().deployments?.maxAgeHours;

    if (hours === undefined) {
        return null;
    }

    if (!Number.isFinite(hours) || hours <= 0) {
        throw new Error(
            `the config \`deployments.maxAgeHours\` has to be a positive number of hours, but is '${hours}'`
        );
    }

    return hours * 3600;
}

export interface S3Settings {
    bucket: string;
    region: string;
    accessKeyId: string;
    secretAccessKey: string;
    endpoint: string | undefined;
    prefix: string;
}

/** the storage of the event archives */
export function s3Settings(): S3Settings {
    return readS3Settings("archive.s3", current().archive?.s3);
}

/** the storage of the files, the one of the archives unless they have their own */
export function fileS3Settings(): S3Settings {
    const { files, archive } = current();
    return files?.s3
        ? readS3Settings("files.s3", files.s3)
        : readS3Settings(archive?.s3 ? "archive.s3" : "files.s3", archive?.s3);
}

function readS3Settings(
    path: string,
    s3: NonNullable<NonNullable<SequentialConfig["archive"]>["s3"]> = {}
): S3Settings {
    const required = (key: "bucket" | "region" | "accessKeyId" | "secretAccessKey") => {
        const value = s3[key];

        if (!value) {
            throw new Error(`the config \`${path}.${key}\` is required`);
        }

        return value;
    };

    return {
        bucket: required("bucket"),
        region: required("region"),
        accessKeyId: required("accessKeyId"),
        secretAccessKey: required("secretAccessKey"),
        endpoint: s3.endpoint || undefined,
        prefix: s3.prefix ?? "",
    };
}

export function filesSecret() {
    const secret = secretOf("files");

    if (!secret) {
        throw new Error("the config `secrets.files` is required");
    }

    return secret;
}

export function fileSettings() {
    const files = current().files ?? {};
    const positive = (
        key: "maxSizeMb" | "unusedAfterDays" | "deleteAfterDays",
        fallback: number
    ) => {
        const value = files[key] ?? fallback;

        if (!Number.isFinite(value) || value <= 0) {
            throw new Error(
                `the config \`files.${key}\` has to be a positive number, but is '${value}'`
            );
        }

        return value;
    };

    return {
        uploadScopes: files.permissions?.upload ?? [],
        maxSizeBytes: Math.floor(positive("maxSizeMb", 100) * 1024 * 1024),
        unusedAfterSeconds: positive("unusedAfterDays", 30) * 86_400,
        deleteAfterSeconds: positive("deleteAfterDays", 7) * 86_400,
        url: (files.url || "/.well-known/sequential/files").replace(/\/+$/, ""),
    };
}

/** null if no new events are archived */
export function archiveThresholds() {
    const { olderThanDays, batchSize } = current().archive ?? {};

    if (olderThanDays === undefined) {
        return null;
    }

    if (!Number.isFinite(olderThanDays) || olderThanDays <= 0) {
        throw new Error(
            `the config \`archive.olderThanDays\` has to be a positive number of days, but is '${olderThanDays}'`
        );
    }

    if (batchSize === undefined || !Number.isSafeInteger(batchSize) || batchSize <= 0) {
        throw new Error(
            `the config \`archive.batchSize\` has to be a positive integer, but is '${batchSize}'`
        );
    }

    return { olderThanSeconds: olderThanDays * 86_400, batchSize };
}
