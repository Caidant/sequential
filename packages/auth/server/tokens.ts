import { EncryptJWT, jwtDecrypt, jwtVerify, SignJWT } from "jose";
import { AuthError } from "@/shared/errors";
import type { Config } from "./config";
import { deriveKey, randomToken } from "./crypto";

/**
 * The tokens which are not access tokens. They are encrypted (JWE) with a key per purpose, so
 * sequential, which only accepts signed tokens, never takes one for an access token, and no token
 * of one purpose is valid for another.
 */
export interface TokenPayloads {
    register: {
        email: string;
        name: string | null;
        fields: Record<string, unknown>;
    };
    "reset-password": { userId: string; credentialVersion: number };
    invite: { inviteId: string };
    "change-email": { userId: string; credentialVersion: number; email: string };
    "two-factor": {
        userId: string;
        credentialVersion: number;
        /** the account of a provider which is linked once the second factor was right */
        link: string | null;
    };
    /** allows to set up the first second factor of a user, and nothing else */
    "two-factor-setup": {
        userId: string;
        credentialVersion: number;
        /** the account of a provider which is linked once the second factor is set up */
        link: string | null;
    };
    sso: {
        provider: string;
        state: string;
        codeVerifier: string;
        nonce: string;
        returnTo: string;
        invite: string | null;
        /** set if a logged in user links the provider */
        link: { userId: string; sessionId: string; credentialVersion: number } | null;
    };
}

export type TokenPurpose = keyof TokenPayloads;

export type DecodedToken<P extends TokenPurpose> = TokenPayloads[P] & {
    tenantId: string;
    jti: string;
    exp: number;
};

export async function createToken<P extends TokenPurpose>(
    config: Config,
    purpose: P,
    tenantId: string,
    payload: TokenPayloads[P],
    ttlSeconds: number
) {
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000);
    const token = await new EncryptJWT({ data: payload, tenantId, purpose })
        .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
        .setJti(randomToken(16))
        .setExpirationTime(Math.floor(expiresAt.getTime() / 1000))
        .encrypt(deriveKey(config.secret, `token:${purpose}`));

    return { token, expiresAt };
}

/** @throws AuthError `invalid_token` if it is not a valid token of this purpose */
export async function readToken<P extends TokenPurpose>(
    config: Config,
    purpose: P,
    token: string
): Promise<DecodedToken<P>> {
    try {
        const { payload } = await jwtDecrypt(token, deriveKey(config.secret, `token:${purpose}`), {
            keyManagementAlgorithms: ["dir"],
            contentEncryptionAlgorithms: ["A256GCM"],
            requiredClaims: ["exp", "jti"],
        });

        if (payload.purpose !== purpose || typeof payload.tenantId !== "string") {
            throw new Error("wrong claims");
        }

        return {
            ...(payload.data as TokenPayloads[P]),
            tenantId: payload.tenantId,
            jti: payload.jti!,
            exp: payload.exp!,
        };
    } catch {
        throw new AuthError("invalid_token");
    }
}

/** like readToken, for a token which also has to belong to the tenant of the request */
export async function readTenantToken<P extends TokenPurpose>(
    config: Config,
    purpose: P,
    tenantId: string,
    token: string
) {
    const decoded = await readToken(config, purpose, token);

    if (decoded.tenantId !== tenantId) {
        throw new AuthError("invalid_token");
    }

    return decoded;
}

const encoder = new TextEncoder();

export async function createAccessToken(
    config: Config,
    claims: {
        tenantId: string;
        userId: string;
        sessionId: string;
        scopes: readonly string[];
        /** the claims of the app, they never replace the ones above */
        custom?: Record<string, unknown>;
    },
    expiresAtSeconds: number
) {
    return await new SignJWT({
        ...claims.custom,
        tenantId: claims.tenantId,
        sid: claims.sessionId,
        scopes: claims.scopes,
    })
        .setProtectedHeader({ alg: "HS256", typ: "JWT" })
        .setSubject(claims.userId)
        .setIssuedAt()
        .setExpirationTime(expiresAtSeconds)
        .sign(encoder.encode(config.jwtSecret));
}

/** what a valid access token says, or null */
export async function readAccessToken(config: Config, token: string) {
    try {
        const { payload } = await jwtVerify(token, encoder.encode(config.jwtSecret), {
            algorithms: ["HS256"],
            requiredClaims: ["exp", "sub"],
        });
        const { tenantId, sid, sub, exp } = payload;

        if (typeof tenantId !== "string" || typeof sid !== "string" || typeof sub !== "string") {
            return null;
        }

        return { tenantId, sessionId: sid, userId: sub, expiresAt: exp! };
    } catch {
        return null;
    }
}
