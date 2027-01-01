import { createRemoteJWKSet, decodeProtectedHeader, jwtVerify, type JWTVerifyGetKey } from "jose";
import { jwtKeys } from "@/sequential/config";
import type { SubscriptionContext } from "@/sequential/subscription/handler";

/** the request has no valid token, the response is a 401 */
export class UnauthorizedError extends Error {}

export const DEFAULT_JWT_COOKIE = "sequential-token";

const SYMMETRIC_ALGORITHMS = ["HS256", "HS384", "HS512"];
const ASYMMETRIC_ALGORITHMS = [
    "RS256",
    "RS384",
    "RS512",
    "PS256",
    "PS384",
    "PS512",
    "ES256",
    "ES384",
    "ES512",
    "EdDSA",
];

const jwksByUrl = new Map<string, JWTVerifyGetKey>();

/**
 * Tenant and caller from the JWT of the request: from the Authorization header as a Bearer token,
 * otherwise from the cookie. The EventSource of a browser sends cookies, but no headers.
 *
 * Tokens signed with a shared secret (HS*) are verified with `auth.jwtSecret`, tokens signed
 * with a key pair with the keys of `auth.jwksUrl`. The algorithm of the token decides, but
 * only those which belong to a configured key are accepted, so that a public key can never be
 * used as a secret. Tokens need an `exp` claim, and the `iss` and `aud` which `auth.issuer` and
 * `auth.audience` ask for.
 *
 * Claims: `tenantId` (string), `scopes` (string[], optional) and `superuser` (boolean, optional).
 * All claims are passed on as `caller.claims`, which the `restrict` of projections compares rows with.
 *
 * @throws UnauthorizedError if the token is missing, invalid, expired or has invalid claims
 */
export async function contextFromJwt(
    request: Request,
    cookieName = DEFAULT_JWT_COOKIE
): Promise<SubscriptionContext> {
    // before the token, a missing key must not look like a caller who is not logged in
    const keys = jwtKeys();
    const token = tokenOf(request, cookieName);
    if (!token) {
        throw new UnauthorizedError("no token");
    }

    const { payload } = await verify(token, keys);
    const { tenantId, scopes = [], superuser } = payload;

    if (
        typeof tenantId !== "string" ||
        !Array.isArray(scopes) ||
        !scopes.every(scope => typeof scope === "string") ||
        (superuser !== undefined && typeof superuser !== "boolean")
    ) {
        throw new UnauthorizedError("invalid claims");
    }

    return {
        tenantId,
        // `exp` is required and was checked by the verification
        expiresAt: new Date(payload.exp! * 1000),
        caller: superuser
            ? { superuser: true, claims: payload }
            : { scopes: scopes as string[], claims: payload },
    };
}

function tokenOf(request: Request, cookieName: string) {
    const authorization = request.headers.get("authorization");
    if (authorization) {
        return /^Bearer (.+)$/i.exec(authorization)?.[1];
    }

    for (const part of (request.headers.get("cookie") ?? "").split(";")) {
        const separator = part.indexOf("=");
        if (part.slice(0, separator).trim() === cookieName) {
            try {
                return decodeURIComponent(part.slice(separator + 1).trim());
            } catch {
                throw new UnauthorizedError("malformed cookie");
            }
        }
    }
}

async function verify(
    token: string,
    { secret, jwksUrl, issuer, audience }: ReturnType<typeof jwtKeys>
) {
    // tokens without the claim are rejected too
    const expected = {
        requiredClaims: ["exp"],
        ...(issuer && { issuer }),
        ...(audience && { audience }),
    };

    let algorithm: string | undefined;
    try {
        algorithm = decodeProtectedHeader(token).alg;
    } catch {
        throw new UnauthorizedError("malformed token");
    }

    try {
        if (secret && algorithm && SYMMETRIC_ALGORITHMS.includes(algorithm)) {
            return await jwtVerify(token, new TextEncoder().encode(secret), {
                algorithms: SYMMETRIC_ALGORITHMS,
                ...expected,
            });
        }

        if (jwksUrl && algorithm && ASYMMETRIC_ALGORITHMS.includes(algorithm)) {
            let keys = jwksByUrl.get(jwksUrl);
            if (!keys) {
                keys = createRemoteJWKSet(new URL(jwksUrl));
                jwksByUrl.set(jwksUrl, keys);
            }
            return await jwtVerify(token, keys, {
                algorithms: ASYMMETRIC_ALGORITHMS,
                ...expected,
            });
        }
    } catch (error) {
        throw new UnauthorizedError(error instanceof Error ? error.message : "invalid token");
    }

    throw new UnauthorizedError("the algorithm of the token is not accepted");
}
