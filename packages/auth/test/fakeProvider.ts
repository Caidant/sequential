// an OIDC provider and the parts of GitHub which are used, on a local port
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

interface Grant {
    challenge: string;
    nonce: string | null;
    clientId: string;
    redirectUri: string;
    /** the claims of the id token */
    claims: Record<string, unknown>;
    /** the claims which only the userinfo endpoint has */
    userinfo?: Record<string, unknown> | undefined;
    github?: { user: object; emails: object[] } | undefined;
    /** signs the id token with a key which is not the one of the provider */
    forged?: boolean | undefined;
}

export const CLIENT_SECRET = "fake-client-secret";

export async function startFakeProvider() {
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const other = await generateKeyPair("RS256");
    const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256", use: "sig" };
    const codes = new Map<string, Grant>();
    const accessTokens = new Map<string, Grant>();
    let origin = "";

    const readBody = async (request: IncomingMessage) => {
        let body = "";
        for await (const chunk of request) {
            body += String(chunk);
        }
        return new URLSearchParams(body);
    };

    const server = createServer(async (request, response) => {
        const url = new URL(request.url!, origin);
        const json = (body: unknown, status = 200) => {
            response.writeHead(status, { "content-type": "application/json" });
            response.end(JSON.stringify(body));
        };
        const path = url.pathname;
        const issuer = path.startsWith("/common/") ? `${origin}/{tenantid}/v2.0` : origin;

        if (path.endsWith("/.well-known/openid-configuration")) {
            return json({
                issuer: path.startsWith("/entra-single/") ? `${origin}/entra-single/v2.0` : issuer,
                authorization_endpoint: `${origin}/authorize`,
                token_endpoint: `${origin}/token`,
                userinfo_endpoint: `${origin}/userinfo`,
                jwks_uri: `${origin}/jwks`,
                response_types_supported: ["code"],
                subject_types_supported: ["public"],
                id_token_signing_alg_values_supported: ["RS256"],
            });
        }

        if (path === "/jwks") {
            return json({ keys: [jwk] });
        }

        if (path === "/token" || path === "/gh/login/oauth/access_token") {
            const body = await readBody(request);
            const grant = codes.get(body.get("code") ?? "");
            codes.delete(body.get("code") ?? "");
            const challenge = createHash("sha256")
                .update(body.get("code_verifier") ?? "")
                .digest("base64url");

            if (
                !grant ||
                grant.challenge !== challenge ||
                grant.redirectUri !== body.get("redirect_uri") ||
                body.get("client_secret") !== CLIENT_SECRET
            ) {
                return json({ error: "invalid_grant" }, 400);
            }

            const accessToken = randomBytes(16).toString("hex");
            accessTokens.set(accessToken, grant);
            if (grant.github) {
                return json({ access_token: accessToken, token_type: "bearer" });
            }

            const idToken = await new SignJWT({
                iss: origin,
                aud: grant.clientId,
                ...(grant.nonce ? { nonce: grant.nonce } : {}),
                ...grant.claims,
            })
                .setProtectedHeader({ alg: "RS256", kid: "k1" })
                .setIssuedAt()
                .setExpirationTime("5m")
                .sign(grant.forged ? other.privateKey : privateKey);

            return json({ access_token: accessToken, token_type: "bearer", id_token: idToken });
        }

        const grant = accessTokens.get(request.headers.authorization?.slice(7) ?? "");
        if (path === "/userinfo" && grant) {
            return json({ sub: grant.claims.sub, ...grant.userinfo });
        }
        if (path === "/gh/api/user" && grant?.github) {
            return json(grant.github.user);
        }
        if (path === "/gh/api/user/emails" && grant?.github) {
            return json(grant.github.emails);
        }

        return json({ error: "not found" }, 404);
    });

    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    return {
        origin,
        close: () => new Promise<void>(resolve => server.close(() => resolve())),
        /** what the provider does when the user agrees: a code for the authorization request */
        authorize(
            authorizationUrl: string,
            grant: Pick<Grant, "claims" | "userinfo" | "github" | "forged"> & {
                nonce?: string;
            }
        ) {
            const url = new URL(authorizationUrl);
            const code = randomBytes(16).toString("hex");
            codes.set(code, {
                challenge: url.searchParams.get("code_challenge")!,
                clientId: url.searchParams.get("client_id")!,
                redirectUri: url.searchParams.get("redirect_uri")!,
                ...grant,
                nonce: grant.nonce ?? url.searchParams.get("nonce"),
            });

            const callback = new URL(url.searchParams.get("redirect_uri")!);
            callback.searchParams.set("code", code);
            callback.searchParams.set("state", url.searchParams.get("state")!);
            return callback;
        },
    };
}

export type FakeProvider = Awaited<ReturnType<typeof startFakeProvider>>;
