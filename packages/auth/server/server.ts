import type { AuthServerImpl, HeadersLike } from "@/server";
import { AuthError, isAuthError } from "@/shared/errors";
import type { AuthEndpoint } from "@/shared/types";
import { resolveConfig, type DefinitionInfo } from "./config";
import {
    findUserByEmail,
    getUser,
    newContext,
    type Client,
    type Context,
    type Sq,
} from "./context";
import {
    newCookie,
    parseCookies,
    replaceCookies,
    serializeCookie,
    type AuthCookie,
} from "./cookies";
import * as firstUser from "./firstUser";
import * as flows from "./flows";
import * as identities from "./identities";
import { asId, asObject, asRoles, normalizeEmail } from "./input";
import * as management from "./management";
import type { AuthServerOptions } from "./options";
import * as sessions from "./sessions";
import { outcome, type Outcome } from "./sessions";
import * as sso from "./sso";
import { readAccessToken } from "./tokens";
import * as twoFactor from "./twoFactor";

type Input = Record<string, unknown>;

/** the only endpoints which also answer for a tenant which does not exist yet */
const tenantSetupEndpoints = new Set<AuthEndpoint>(["GET first-user", "POST first-user"]);

/** what sequential accepts as id */
const TENANT_ID = /^[a-zA-Z0-9_-]{1,60}$/;

const ok = { status: "ok" as const };

type Endpoint = (context: Context, client: Client, input: Input) => Promise<Outcome<unknown>>;

const endpoints: Record<AuthEndpoint, Endpoint> = {
    "GET session": sessions.currentSession,
    "GET providers": async context =>
        outcome({ providers: context.config.providers.map(({ id, name }) => ({ id, name })) }),
    "GET sessions": sessions.listSessions,
    "GET identities": identities.listIdentities,
    "GET roles": management.listRoles,
    "GET first-user": firstUser.firstUserState,

    "POST refresh": sessions.refreshSession,
    "POST login": flows.login,
    "POST logout": sessions.logout,
    "POST logout-all": sessions.logoutAll,
    "POST sessions/revoke": (context, client, input) =>
        sessions.revokeSession(context, client, asId(input.sessionId, "sessionId")),

    "POST first-user": firstUser.createFirstUser,

    "POST register": flows.register,
    "POST register/confirm": flows.confirmRegistration,

    "POST password/forgot": flows.forgotPassword,
    "POST password/reset": flows.resetPassword,
    "POST password/change": flows.changePassword,

    "POST email/change": flows.changeEmail,
    "POST email/confirm": flows.confirmEmailChange,
    "POST profile": flows.updateProfile,

    "POST 2fa/verify": twoFactor.verifyTwoFactor,
    "POST 2fa/setup": twoFactor.setupTwoFactor,
    "POST 2fa/enable": twoFactor.enableTwoFactor,
    "POST 2fa/disable": twoFactor.disableTwoFactor,
    "POST 2fa/recovery-codes": twoFactor.regenerateRecoveryCodes,

    "POST sso/link": sso.startLink,
    "POST sso/unlink": identities.unlinkProvider,

    "POST invites": async (context, client, input) => {
        const session = await sessions.requireFullSession(context, client);
        // before the limits, so that only who may invite can use them up
        if (!session.scopes.includes("auth:users:invite")) {
            throw new AuthError("forbidden");
        }

        const email = normalizeEmail(input.email);
        await context.limitIp(client.tenantId, "emailPerIp", client.ip);
        // the inviter is known, and is told that nothing was sent
        await context.limit(client.tenantId, "emailPerAddress", "invite", email);

        return outcome(
            await management.createInvite(
                context,
                client.tenantId,
                { userId: session.user.id },
                { email, roles: input.roles }
            )
        );
    },
    "POST invites/revoke": async (context, client, input) => {
        const session = await sessions.requireFullSession(context, client);
        await management.revokeInvite(
            context,
            client.tenantId,
            { userId: session.user.id },
            asId(input.inviteId, "inviteId")
        );
        return outcome(ok);
    },
    "POST invites/lookup": management.lookupInvite,
    "POST invites/accept": management.acceptInvite,

    "POST users/update": async (context, client, input) => {
        const session = await sessions.requireFullSession(context, client);
        const user = await management.updateUser(
            context,
            client.tenantId,
            { userId: session.user.id },
            asId(input.userId, "userId"),
            input
        );
        return outcome({ user });
    },
    "POST users/roles": async (context, client, input) => {
        const session = await sessions.requireFullSession(context, client);
        const user = await management.setRoles(
            context,
            client.tenantId,
            { userId: session.user.id },
            asId(input.userId, "userId"),
            asRoles(input.roles)
        );
        return outcome({ user });
    },
    "POST users/disable": async (context, client, input) => {
        const session = await sessions.requireFullSession(context, client);
        await management.setDisabled(
            context,
            client.tenantId,
            { userId: session.user.id },
            asId(input.userId, "userId"),
            true
        );
        return outcome(ok);
    },
    "POST users/enable": async (context, client, input) => {
        const session = await sessions.requireFullSession(context, client);
        await management.setDisabled(
            context,
            client.tenantId,
            { userId: session.user.id },
            asId(input.userId, "userId"),
            false
        );
        return outcome(ok);
    },
    "POST users/delete": async (context, client, input) => {
        const session = await sessions.requireFullSession(context, client);
        const userId = asId(input.userId, "userId");
        await management.deleteUser(context, client.tenantId, { userId: session.user.id }, userId);
        return outcome(
            ok,
            userId === session.user.id ? sessions.clearedCookies(context, client.tenantId) : []
        );
    },

    "POST roles": management.createRole,
    "POST roles/update": management.updateRole,
    "POST roles/delete": management.deleteRole,
};

function isEndpoint(key: string): key is AuthEndpoint {
    return Object.hasOwn(endpoints, key);
}

const MAX_BODY_BYTES = 64 * 1024;

async function readBody(request: Request): Promise<Input> {
    const type = request.headers.get("content-type")?.split(";")[0]!.trim().toLowerCase();
    if (type !== "application/json") {
        throw new AuthError("unsupported_media_type");
    }

    const chunks: Uint8Array[] = [];
    let size = 0;

    for await (const chunk of (request.body ?? []) as AsyncIterable<Uint8Array>) {
        size += chunk.byteLength;
        if (size > MAX_BODY_BYTES) {
            throw new AuthError("payload_too_large");
        }
        chunks.push(chunk);
    }

    if (!size) {
        return {};
    }

    try {
        return asObject(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    } catch {
        throw new AuthError("invalid_request", "the body has to be a JSON object");
    }
}

/** SameSite already keeps the cookies from other sites, this also covers other subdomains */
function assertSameOrigin(context: Context, tenantId: string, request: Request) {
    const origin = request.headers.get("origin");

    if (origin !== null) {
        const allowed = [context.config.baseUrl(tenantId).origin, ...context.config.trustedOrigins];
        if (!allowed.includes(origin)) {
            throw new AuthError("csrf");
        }
        return;
    }

    const site = request.headers.get("sec-fetch-site");
    if (site !== "same-origin" && site !== "none") {
        throw new AuthError("csrf");
    }
}

function withCookies<R extends Response>(response: R, cookies: AuthCookie[]) {
    for (const cookie of cookies) {
        response.headers.append("Set-Cookie", serializeCookie(cookie));
    }

    return response;
}

function errorResponse(error: unknown, onError: (e: unknown) => void) {
    let known: AuthError;

    if (isAuthError(error)) {
        known = error;
    } else {
        // may contain details of the database, which the client must not see
        onError(error);
        known = new AuthError("internal_error");
    }

    const headers = new Headers({ "Cache-Control": "no-store" });
    if (known.retryAfter !== undefined) {
        headers.set("Retry-After", String(known.retryAfter));
    }

    return Response.json(
        {
            error: {
                code: known.code,
                message: known.message,
                ...(known.retryAfter !== undefined ? { retryAfter: known.retryAfter } : {}),
            },
        },
        { status: known.status, headers }
    );
}

function redirect(location: string, cookies: AuthCookie[]) {
    return withCookies(
        new Response(null, {
            status: 302,
            headers: { Location: location, "Cache-Control": "no-store" },
        }),
        cookies
    );
}

export function newServer(
    definition: DefinitionInfo,
    sq: Sq,
    options: AuthServerOptions
): AuthServerImpl {
    const config = resolveConfig(definition, options);
    const context = newContext(config, sq);

    /** @throws AuthError `unknown_tenant`, also for tenants which do not exist */
    async function existingTenant(tenantId: string | null | undefined) {
        if (!tenantId || !(await sq.tenantExists(tenantId))) {
            throw new AuthError("unknown_tenant");
        }

        return tenantId;
    }

    /**
     * The tenant of a request to an endpoint, which has to exist, or to be one which the first
     * user may create.
     */
    async function tenantFor(endpoint: AuthEndpoint, tenantId: string | null | undefined) {
        if (
            tenantSetupEndpoints.has(endpoint) &&
            tenantId &&
            TENANT_ID.test(tenantId) &&
            !(await sq.tenantExists(tenantId)) &&
            (await config.firstUserAllowed(tenantId))
        ) {
            return tenantId;
        }

        return await existingTenant(tenantId);
    }

    function clientOf(tenantId: string, headers: HeadersLike, request: Request): Client {
        return {
            tenantId,
            ip: config.clientIp(request),
            userAgent: headers.get("user-agent"),
            cookieHeader: headers.get("cookie"),
            authorization: headers.get("authorization"),
        };
    }

    function requestOf(input: Request | HeadersLike) {
        if (input instanceof Request) {
            return input;
        }

        const headers = new Headers();
        for (const name of [
            "host",
            "cookie",
            "authorization",
            "user-agent",
            "x-forwarded-for",
            "x-forwarded-host",
            "x-forwarded-proto",
            "x-real-ip",
        ]) {
            const value = input.get(name);
            if (value !== null) {
                headers.set(name, value);
            }
        }

        const protocol =
            input.get("x-forwarded-proto")?.split(",")[0] === "http" ? "http" : "https";
        return new Request(`${protocol}://${input.get("host") || "localhost"}/`, { headers });
    }

    async function handleSso(request: Request, url: URL, id: string, callback: boolean) {
        const resolved = (await config.resolveTenant(request)) || null;
        let tenantId: string | null = null;

        try {
            if (request.method !== "GET") {
                throw new AuthError("method_not_allowed");
            }

            if (!callback) {
                tenantId = await existingTenant(resolved);
                const { location, cookies } = await sso.startLogin(
                    context,
                    clientOf(tenantId, request.headers, request),
                    id,
                    url
                );
                return redirect(location, cookies);
            }

            // the url of the callback is fixed at the provider and might not say the tenant
            const flow = await sso.readFlow(context, request.headers.get("cookie"));
            if (resolved !== null && resolved !== flow.tenantId) {
                throw new AuthError("sso_failed");
            }

            tenantId = await existingTenant(flow.tenantId);
            const { location, cookies } = await sso.finishFlow(
                context,
                clientOf(tenantId, request.headers, request),
                id,
                url,
                flow
            );

            return redirect(location, [
                newCookie(config, tenantId, sessions.SSO_COOKIE, "", 0),
                ...cookies,
            ]);
        } catch (error) {
            if (!tenantId) {
                return errorResponse(error, config.onError);
            }

            if (!isAuthError(error)) {
                config.onError(error);
            }

            // it is a navigation of the browser: the app shows what happened
            const code = isAuthError(error) ? error.code : "internal_error";
            return redirect(
                config.pageUrl(tenantId, "signIn", { error: code }).href,
                callback ? [newCookie(config, tenantId, sessions.SSO_COOKIE, "", 0)] : []
            );
        }
    }

    async function handle(request: Request): Promise<Response> {
        let tenantId: string | null = null;

        try {
            const url = new URL(request.url);
            if (!url.pathname.startsWith(`${config.basePath}/`)) {
                throw new AuthError("not_found");
            }

            const path = url.pathname.slice(config.basePath.length + 1).replace(/\/+$/, "");
            const ssoMatch = /^sso\/([a-zA-Z0-9_-]+)(\/callback)?$/.exec(path);

            if (ssoMatch && !["link", "unlink"].includes(ssoMatch[1]!)) {
                return await handleSso(request, url, ssoMatch[1]!, !!ssoMatch[2]);
            }

            const key = `${request.method} ${path}`;
            if (!isEndpoint(key)) {
                const exists = isEndpoint(`GET ${path}`) || isEndpoint(`POST ${path}`);
                throw new AuthError(exists ? "method_not_allowed" : "not_found");
            }

            tenantId = await tenantFor(key, await config.resolveTenant(request));

            let input: Input = {};
            if (request.method === "POST") {
                assertSameOrigin(context, tenantId, request);
                input = await readBody(request);
            }

            const { data, cookies } = await endpoints[key](
                context,
                clientOf(tenantId, request.headers, request),
                input
            );

            return withCookies(
                Response.json(data, { headers: { "Cache-Control": "no-store" } }),
                cookies
            );
        } catch (error) {
            const response = errorResponse(error, config.onError);

            // a refresh token which is worth nothing is not sent again
            if (tenantId && isAuthError(error) && error.code === "unauthenticated") {
                return withCookies(response, sessions.clearedCookies(context, tenantId));
            }

            return response;
        }
    }

    const reader = async (tenantId: string) => {
        return context.reader(await existingTenant(tenantId));
    };

    return {
        handle,
        getSession: async (input, options) => {
            const request = requestOf(input);
            const resolved = options?.tenantId ?? (await config.resolveTenant(request));
            if (!resolved || !(await sq.tenantExists(resolved))) {
                return null;
            }

            const session = await sessions.findSession(
                context,
                clientOf(resolved, input instanceof Request ? input.headers : input, request)
            );
            if (!session) {
                return null;
            }

            return {
                id: session.row.id,
                tenantId: resolved,
                user: session.user,
                scopes: session.scopes,
                caller: {
                    scopes: session.scopes,
                    claims: {
                        ...(await config.claims({ tenantId: resolved, user: session.user })),
                        tenantId: resolved,
                        sub: session.user.id,
                        sid: session.row.id,
                        scopes: session.scopes,
                    },
                },
            };
        },
        call: async (endpoint, input, options) => {
            if (!isEndpoint(endpoint)) {
                throw new AuthError("not_found");
            }

            const request = requestOf(options.headers);
            const tenantId = await tenantFor(
                endpoint,
                options.tenantId ?? (await config.resolveTenant(request))
            );

            return await endpoints[endpoint](
                context,
                clientOf(tenantId, options.headers, request),
                input === undefined ? {} : asObject(input)
            );
        },
        withFreshSession: async (request, next) => {
            const headers = new Headers(request.headers);
            const url = new URL(request.url);
            const cookies = parseCookies(headers.get("cookie"));
            let changed: AuthCookie[] = [];

            try {
                if (
                    cookies.has(config.cookies.refreshToken) &&
                    !url.pathname.startsWith(`${config.basePath}/`)
                ) {
                    const tenantId = await config.resolveTenant(request);
                    const token = cookies.get(config.cookies.accessToken);
                    const claims = token ? await readAccessToken(config, token) : null;
                    // renewed a bit early, the page still has to load
                    const margin = Math.min(30, Math.floor(config.ttl.accessToken / 5));
                    const fresh =
                        claims &&
                        claims.tenantId === tenantId &&
                        claims.expiresAt - Date.now() / 1000 > margin;

                    if (!fresh && tenantId && (await sq.tenantExists(tenantId))) {
                        try {
                            changed = (
                                await sessions.refreshSession(
                                    context,
                                    clientOf(tenantId, headers, request)
                                )
                            ).cookies;
                        } catch (error) {
                            if (!isAuthError(error) || error.code !== "unauthenticated") {
                                throw error;
                            }
                            changed = sessions.clearedCookies(context, tenantId);
                        }
                    }
                }
            } catch (error) {
                // the page is served without a fresh token, its own checks still apply
                config.onError(error);
            }

            if (changed.length) {
                headers.set(
                    "cookie",
                    replaceCookies(
                        headers.get("cookie"),
                        Object.fromEntries(
                            changed.map(c => [c.name, c.options.maxAge ? c.value : null])
                        )
                    )
                );
            }

            const response = withCookies(await next(headers), changed);
            if (changed.length) {
                // no cache may give the cookies of one user to another
                response.headers.set("Cache-Control", "private, no-store");
            }

            return response;
        },
        admin: {
            createTenant: async (tenantId, owner) =>
                await management.createOwner(context, tenantId, owner),
            createUser: async (tenantId, input) => {
                await reader(tenantId);
                return await management.createUser(context, tenantId, input);
            },
            getUser: async (tenantId, userId) => await getUser(await reader(tenantId), userId),
            getUserByEmail: async (tenantId, email) =>
                await findUserByEmail(await reader(tenantId), normalizeEmail(email)),
            updateUser: async (tenantId, userId, input) => {
                await reader(tenantId);
                return await management.updateUser(context, tenantId, "system", userId, input);
            },
            setRoles: async (tenantId, userId, roles) => {
                await reader(tenantId);
                return await management.setRoles(
                    context,
                    tenantId,
                    "system",
                    userId,
                    asRoles(roles)
                );
            },
            setPassword: async (tenantId, userId, password) => {
                await reader(tenantId);
                await management.setPassword(context, tenantId, userId, password);
            },
            disableUser: async (tenantId, userId) => {
                await reader(tenantId);
                await management.setDisabled(context, tenantId, "system", userId, true);
            },
            enableUser: async (tenantId, userId) => {
                await reader(tenantId);
                await management.setDisabled(context, tenantId, "system", userId, false);
            },
            deleteUser: async (tenantId, userId) => {
                await reader(tenantId);
                await management.deleteUser(context, tenantId, "system", asId(userId, "userId"));
            },
            disableTwoFactor: async (tenantId, userId) => {
                await reader(tenantId);
                await management.removeTwoFactor(context, tenantId, userId);
            },
            revokeSessions: async (tenantId, userId) => {
                await reader(tenantId);
                await management.revokeUserSessions(context, tenantId, userId);
            },
            invite: async (tenantId, input) => {
                await reader(tenantId);
                return await management.createInvite(context, tenantId, "system", input);
            },
            revokeInvite: async (tenantId, inviteId) => {
                await reader(tenantId);
                await management.revokeInvite(context, tenantId, "system", inviteId);
            },
        },
    };
}
