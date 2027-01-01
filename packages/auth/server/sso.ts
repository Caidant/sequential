import { decodeJwt } from "jose";
import * as oauth from "oauth4webapi";
import type { GithubProvider, OidcProvider, SsoProvider } from "@/providers";
import { AuthError, isAuthError } from "@/shared/errors";
import {
    AUTH_LOCK,
    findUserByEmail,
    getCredentials,
    getUser,
    type Client,
    type Context,
} from "./context";
import { newCookie, parseCookies, type AuthCookie } from "./cookies";
import { insertUser } from "./flows";
import { findIdentityOwner, identityOf } from "./identities";
import { asName, asString, normalizeEmail } from "./input";
import { invalidateInvites } from "./invites";
import { usableInvite } from "./management";
import {
    CHALLENGE_COOKIE,
    clearedCookies,
    loggedIn,
    outcome,
    requireRefreshSession,
    requireSession,
    setupChallenge,
    SSO_COOKIE,
    startSession,
} from "./sessions";
import {
    createToken,
    readTenantToken,
    readToken,
    type DecodedToken,
    type TokenPayloads,
} from "./tokens";
import { challengeFor, reauthenticate } from "./twoFactor";

function providerOf(context: Context, id: string): SsoProvider {
    const provider = context.config.providers.find(p => p.id === id);
    if (!provider) {
        throw new AuthError("provider_not_found");
    }

    if (!provider.clientId || !provider.clientSecret) {
        throw new Error(`the provider '${id}' has no clientId or clientSecret`);
    }

    return provider;
}

/** http is only for providers which run on this machine, e.g. in tests */
function requestOptions(url: string) {
    const { protocol, hostname } = new URL(url);
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(hostname);

    return protocol === "http:" && local ? { [oauth.allowInsecureRequests]: true as const } : {};
}

const DISCOVERY_TTL_MS = 3600_000;
const discovered = new Map<string, { server: oauth.AuthorizationServer; at: number }>();

async function authorizationServer(provider: SsoProvider): Promise<oauth.AuthorizationServer> {
    if (provider.kind === "github") {
        return {
            issuer: provider.endpoints.issuer,
            authorization_endpoint: provider.endpoints.authorize,
            token_endpoint: provider.endpoints.token,
        };
    }

    const cached = discovered.get(provider.issuer);
    if (cached && cached.at > Date.now() - DISCOVERY_TTL_MS) {
        return cached.server;
    }

    const issuer = new URL(provider.issuer);
    const response = await oauth.discoveryRequest(issuer, requestOptions(provider.issuer));
    let server: oauth.AuthorizationServer;

    if (provider.emailVerification === "microsoft" && isMultiTenant(provider)) {
        // the issuer is a template with `{tenantid}`, the one of a token is checked with its claims
        if (!response.ok) {
            throw new Error(`discovery of ${provider.issuer} failed with ${response.status}`);
        }
        server = (await response.json()) as oauth.AuthorizationServer;
    } else {
        server = await oauth.processDiscoveryResponse(issuer, response);
    }

    discovered.set(provider.issuer, { server, at: Date.now() });
    return server;
}

function isMultiTenant(provider: OidcProvider) {
    return /\/(common|organizations|consumers)\/v2\.0\/?$/i.test(provider.issuer);
}

const redirectUri = (context: Context, tenantId: string, provider: SsoProvider) =>
    new URL(
        `${context.config.basePath}/sso/${provider.id}/callback`,
        context.config.baseUrl(tenantId)
    ).href;

/** a path on the app to go back to. Everything else becomes "/", so no link can lead elsewhere */
export function safeReturnTo(value: unknown) {
    if (typeof value !== "string" || !value.startsWith("/") || value.length > 2000) {
        return "/";
    }

    // browsers treat backslashes like slashes and skip tabs and newlines: "/\\evil.com"
    // oxlint-disable-next-line no-control-regex
    if (/[\\\u0000- ]/.test(value)) {
        return "/";
    }

    const url = new URL(value, "http://app.invalid");
    return url.origin === "http://app.invalid" && !url.pathname.startsWith("//")
        ? `${url.pathname}${url.search}${url.hash}`
        : "/";
}

async function startFlow(
    context: Context,
    tenantId: string,
    provider: SsoProvider,
    flow: Pick<TokenPayloads["sso"], "returnTo" | "invite" | "link">
) {
    const server = await authorizationServer(provider);
    const state = oauth.generateRandomState();
    const nonce = oauth.generateRandomNonce();
    const codeVerifier = oauth.generateRandomCodeVerifier();

    const url = new URL(server.authorization_endpoint!);
    url.searchParams.set("client_id", provider.clientId);
    url.searchParams.set("redirect_uri", redirectUri(context, tenantId, provider));
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", provider.scopes.join(" "));
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge", await oauth.calculatePKCECodeChallenge(codeVerifier));
    url.searchParams.set("code_challenge_method", "S256");
    if (provider.kind === "oidc") {
        url.searchParams.set("nonce", nonce);
    }

    // the cookie binds the state to this browser
    const { token } = await createToken(
        context.config,
        "sso",
        tenantId,
        { provider: provider.id, state, nonce, codeVerifier, ...flow },
        context.config.ttl.sso
    );

    return {
        url: url.href,
        cookie: newCookie(context.config, tenantId, SSO_COOKIE, token, context.config.ttl.sso),
    };
}

/** `GET sso/<provider>`: sends the browser to the provider to log in */
export async function startLogin(context: Context, client: Client, id: string, url: URL) {
    const provider = providerOf(context, id);
    const invite = url.searchParams.get("invite");
    if (invite !== null) {
        await readTenantToken(context.config, "invite", client.tenantId, invite);
    }

    const flow = await startFlow(context, client.tenantId, provider, {
        returnTo: safeReturnTo(url.searchParams.get("returnTo")),
        invite,
        link: null,
    });

    return { location: flow.url, cookies: [flow.cookie] };
}

/** `POST sso/link`: the url to send a logged in user to, to link a provider */
export async function startLink(context: Context, client: Client, input: Record<string, unknown>) {
    const session = await requireSession(context, client);
    const provider = providerOf(context, asString(input.provider, "provider", 100));
    const { credentialVersion } = await reauthenticate(context, client, session, input);

    const flow = await startFlow(context, client.tenantId, provider, {
        returnTo: safeReturnTo(input.returnTo),
        invite: null,
        link: { userId: session.user.id, sessionId: session.row.id, credentialVersion },
    });

    return outcome({ url: flow.url }, [flow.cookie]);
}

/** the account which the provider says the user has there */
interface ProviderAccount {
    subject: string;
    email: string | null;
    emailVerified: boolean;
    name: string | null;
}

function emailOf(value: unknown) {
    try {
        return normalizeEmail(value);
    } catch {
        return null;
    }
}

function nameOf(value: unknown) {
    return typeof value === "string" ? asName(value.slice(0, 200)) : null;
}

const isTrue = (value: unknown) => value === true || value === "true" || value === "1";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function oidcAccount(
    provider: OidcProvider,
    server: oauth.AuthorizationServer,
    response: Response,
    nonce: string
): Promise<ProviderAccount> {
    const microsoft = provider.emailVerification === "microsoft";
    let expected = server;

    if (microsoft && isMultiTenant(provider)) {
        const body = (await response.clone().json()) as { id_token?: unknown };
        const tid = typeof body.id_token === "string" ? decodeJwt(body.id_token).tid : undefined;
        if (typeof tid !== "string" || !UUID.test(tid)) {
            throw new AuthError("sso_failed");
        }

        expected = { ...server, issuer: server.issuer.replace("{tenantid}", tid) };
    }

    const client: oauth.Client = { client_id: provider.clientId };
    const result = await oauth.processAuthorizationCodeResponse(expected, client, response, {
        expectedNonce: nonce,
        requireIdToken: true,
    });
    await oauth.validateApplicationLevelSignature(
        expected,
        response,
        requestOptions(server.issuer)
    );

    const claims = oauth.getValidatedIdTokenClaims(result)!;
    let profile: Record<string, unknown> = claims;

    // some providers only have the address at their userinfo endpoint
    if (claims.email === undefined && server.userinfo_endpoint && !microsoft) {
        const info = await oauth.processUserInfoResponse(
            expected,
            client,
            claims.sub,
            await oauth.userInfoRequest(
                expected,
                client,
                result.access_token,
                requestOptions(server.userinfo_endpoint)
            )
        );
        profile = { ...claims, ...info };
    }

    const email = emailOf(profile.email);
    let emailVerified = false;
    if (provider.emailVerification === "claim") {
        emailVerified = isTrue(profile.email_verified);
    } else if (microsoft) {
        // the email claim of Entra is whatever the admin of the user's tenant wrote there
        emailVerified =
            isTrue(profile.xms_edov) || (provider.trustEmail === true && !isMultiTenant(provider));
    }

    return {
        // oxlint-disable-next-line typescript/no-base-to-string -- a string in every token of Entra
        subject: microsoft ? `${String(claims.tid ?? "")}:${claims.sub}` : claims.sub,
        email,
        emailVerified: !!email && emailVerified,
        name: nameOf(profile.name),
    };
}

async function githubAccount(
    provider: GithubProvider,
    server: oauth.AuthorizationServer,
    response: Response
): Promise<ProviderAccount> {
    const result = await oauth.processAuthorizationCodeResponse(
        server,
        { client_id: provider.clientId },
        response
    );

    const get = async (url: string) => {
        const response = await fetch(url, {
            headers: {
                Authorization: `Bearer ${result.access_token}`,
                Accept: "application/vnd.github+json",
                "User-Agent": "sequential-auth",
            },
            signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok) {
            throw new Error(`${url} answered with ${response.status}`);
        }

        return (await response.json()) as unknown;
    };

    const user = (await get(provider.endpoints.user)) as {
        id?: unknown;
        login?: unknown;
        name?: unknown;
    };
    if (typeof user.id !== "number" && typeof user.id !== "string") {
        throw new AuthError("sso_failed");
    }

    // the address of the profile is chosen freely, only the list says what is verified
    const emails = (await get(provider.endpoints.emails)) as {
        email?: unknown;
        primary?: unknown;
        verified?: unknown;
    }[];
    const primary = Array.isArray(emails)
        ? emails.find(entry => entry.primary === true && entry.verified === true)
        : undefined;
    const email = emailOf(primary?.email);

    return {
        subject: String(user.id),
        email,
        emailVerified: !!email,
        name: nameOf(user.name) ?? nameOf(user.login),
    };
}

async function fetchAccount(
    context: Context,
    tenantId: string,
    provider: SsoProvider,
    flow: DecodedToken<"sso">,
    url: URL
) {
    try {
        const server = await authorizationServer(provider);
        const client: oauth.Client = { client_id: provider.clientId };

        // Microsoft's multi-tenant issuer is only known with the token
        const params = oauth.validateAuthResponse(
            provider.kind === "oidc" && isMultiTenant(provider)
                ? { ...server, authorization_response_iss_parameter_supported: false }
                : server,
            client,
            url,
            flow.state
        );
        const clientAuth =
            provider.kind === "oidc" && provider.clientAuth === "client_secret_basic"
                ? oauth.ClientSecretBasic(provider.clientSecret)
                : oauth.ClientSecretPost(provider.clientSecret);
        const response = await oauth.authorizationCodeGrantRequest(
            server,
            client,
            clientAuth,
            params,
            redirectUri(context, tenantId, provider),
            flow.codeVerifier,
            requestOptions(server.token_endpoint!)
        );

        return provider.kind === "github"
            ? await githubAccount(provider, server, response)
            : await oidcAccount(provider, server, response, flow.nonce);
    } catch (error) {
        if (isAuthError(error)) {
            throw error;
        }

        // the user cancelling is nothing to report
        if (!(
            error instanceof oauth.AuthorizationResponseError && error.error === "access_denied"
        )) {
            context.config.onError(error);
        }
        throw new AuthError("sso_failed");
    }
}

/** the flow of a callback, from the cookie of the browser. It also says which tenant it is for */
export async function readFlow(context: Context, cookieHeader: string | null) {
    const token = parseCookies(cookieHeader).get(SSO_COOKIE);
    if (!token) {
        throw new AuthError("sso_failed");
    }

    try {
        return await readToken(context.config, "sso", token);
    } catch {
        throw new AuthError("sso_failed");
    }
}

/** `GET sso/<provider>/callback`: the browser is back from the provider */
export async function finishFlow(
    context: Context,
    client: Client,
    id: string,
    url: URL,
    flow: DecodedToken<"sso">
): Promise<{ location: string; cookies: AuthCookie[] }> {
    const { config } = context;
    const { tenantId } = client;
    const provider = providerOf(context, id);
    if (flow.provider !== provider.id || flow.tenantId !== tenantId) {
        throw new AuthError("sso_failed");
    }

    const account = await fetchAccount(context, tenantId, provider, flow, url);
    const identity = identityOf(context, tenantId, provider.id, account.subject);
    const appUrl = (path: string) => new URL(path, config.baseUrl(tenantId)).href;

    if (flow.link) {
        const { userId, sessionId, credentialVersion } = flow.link;
        // a linked provider is a way to log in
        const session = await requireRefreshSession(context, client);
        if (session.row.id !== sessionId || session.user.id !== userId) {
            throw new AuthError("unauthenticated");
        }

        await context.command(tenantId, async tx => {
            await tx.lock(AUTH_LOCK);
            const credentials = await getCredentials(tx, userId);
            if (
                credentials?.credentialVersion !== credentialVersion ||
                !(await tx.getById("authSessions", sessionId))
            ) {
                throw new AuthError("unauthenticated");
            }

            const owner = await findIdentityOwner(tx, identity);
            if (owner && owner.id !== userId) {
                throw new AuthError("identity_in_use");
            }
            if (!owner) {
                await tx.publishEvent({
                    name: "AuthIdentityLinked",
                    payloadFields: { userId, identity },
                });
            }
        });

        return { location: appUrl(flow.returnTo), cookies: [] };
    }

    let inviteId: string | null = null;
    if (flow.invite !== null) {
        inviteId = (await readTenantToken(config, "invite", tenantId, flow.invite)).inviteId;
    }

    const result = await context.command(tenantId, async tx => {
        await tx.lock(AUTH_LOCK);

        const found = await findIdentityOwner(tx, identity);
        if (found) {
            // the search locks nothing. Whether there is a second factor is decided by what the
            // row says once it is locked, a concurrent `2fa/enable` might just have committed
            const owner = await getCredentials(tx, found.id);
            const user = owner ? await getUser(tx, found.id) : null;
            if (!owner || !user || !owner.identities.includes(identity)) {
                throw new AuthError("sso_failed");
            }
            if (user.disabled) {
                throw new AuthError("user_disabled");
            }
            if (owner.totpSecret) {
                return {
                    type: "challenge" as const,
                    userId: user.id,
                    version: owner.credentialVersion,
                    link: null,
                };
            }

            return { ...(await startSession(context, tx, client, user)), closedInvites: [] };
        }

        if (inviteId) {
            const invite = await usableInvite(context, tx, inviteId);
            // the link can be sent to anyone, so it says nothing about whose account came back
            if (!account.email || !account.emailVerified) {
                throw new AuthError("email_not_verified");
            }
            if (account.email !== invite.email) {
                throw new AuthError("email_mismatch");
            }
            if (await findUserByEmail(tx, invite.email)) {
                throw new AuthError("email_taken");
            }

            const { user, closedInvites } = await insertUser(tx, {
                email: invite.email,
                name: account.name,
                passwordHash: null,
                roles: invite.roles,
                emailVerified: true,
                identity,
                fields: {},
            });

            return { ...(await startSession(context, tx, client, user)), closedInvites };
        }

        // without a verified address, nothing is told about whether it has a user
        if (!account.email || !account.emailVerified) {
            throw new AuthError(
                config.registration === "open" ? "email_not_verified" : "registration_closed"
            );
        }

        const match = await findUserByEmail(tx, account.email);
        if (match) {
            // as above: everything is decided by what is read once the user is locked
            const credentials = await getCredentials(tx, match.id);
            const existing = credentials ? await getUser(tx, match.id) : null;
            if (!credentials || existing?.email !== account.email) {
                throw new AuthError("sso_failed");
            }
            if (existing.disabled) {
                throw new AuthError("user_disabled");
            }
            if (!provider.autoLink || !existing.emailVerified) {
                throw new AuthError("account_exists");
            }

            if (credentials.totpSecret) {
                // linked only once the second factor was right
                return {
                    type: "challenge" as const,
                    userId: existing.id,
                    version: credentials.credentialVersion,
                    link: identity,
                };
            }

            return {
                ...(await startSession(context, tx, client, existing, identity)),
                closedInvites: [],
            };
        }

        if (config.registration !== "open") {
            throw new AuthError("registration_closed");
        }

        const { user, closedInvites } = await insertUser(tx, {
            email: account.email,
            name: account.name,
            passwordHash: null,
            roles: config.defaultRoles,
            emailVerified: true,
            identity,
            fields: {},
        });

        return { ...(await startSession(context, tx, client, user)), closedInvites };
    });

    if (result.type === "challenge") {
        const { data } = await challengeFor(
            context,
            client,
            result.userId,
            result.version,
            result.link
        );
        const location = config.pageUrl(tenantId, "twoFactor", { returnTo: flow.returnTo }).href;

        return {
            location,
            cookies: [
                newCookie(config, tenantId, CHALLENGE_COOKIE, data.challenge, config.ttl.twoFactor),
            ],
        };
    }

    await invalidateInvites(context, tenantId, result.closedInvites);

    if (result.type === "setup") {
        return {
            location: config.pageUrl(tenantId, "twoFactorSetup", { returnTo: flow.returnTo }).href,
            cookies: [
                // the page acts for the user of the challenge, not for who was logged in before
                ...clearedCookies(context, tenantId).filter(c => c.name !== CHALLENGE_COOKIE),
                newCookie(
                    config,
                    tenantId,
                    CHALLENGE_COOKIE,
                    await setupChallenge(context, client, result),
                    config.ttl.twoFactorSetup
                ),
            ],
        };
    }

    const { cookies } = await loggedIn(context, client, result.session, result.user);
    return { location: appUrl(flow.returnTo), cookies };
}
