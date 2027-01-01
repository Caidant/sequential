import type { DefinitionInfo } from "./server/config";
import type { Sq } from "./server/context";
import type { AuthCookie } from "./server/cookies";
import type { AuthServerOptions } from "./server/options";
import type {
    AdminProfileInput,
    AuthApi,
    AuthEndpoint,
    AuthTypes,
    RoleOf,
    ScopeOf,
    User,
} from "./shared/types";

/** headers of a request, also the ones `headers()` of Next.js returns */
export interface HeadersLike {
    get(name: string): string | null;
}

/** the session of a request, on the server */
export interface Session<T extends AuthTypes = AuthTypes> {
    id: string;
    tenantId: string;
    user: User<T>;
    scopes: ScopeOf<T>[];
    /** who reads and publishes as this user, for the functions of sequential */
    caller: {
        scopes: ScopeOf<T>[];
        claims: { tenantId: string; sub: string; sid: string; scopes: ScopeOf<T>[] };
    };
}

/** what `auth.server` needs of the instance of sequential */
export interface SequentialInstance {
    command: (...args: any[]) => Promise<any>;
    getById: (...args: any[]) => Promise<any>;
    getAll: (...args: any[]) => Promise<any>;
    getPaginated: (...args: any[]) => Promise<any>;
    invalidate: (...args: any[]) => Promise<void>;
    tenantExists: (tenantId: string) => Promise<boolean>;
}

/**
 * User management without a session, for scripts, jobs and trusted server code. Nothing checks who
 * calls it. All of it throws an `AuthError` if it fails.
 */
export interface AuthAdmin<T extends AuthTypes = AuthTypes> {
    /**
     * Creates the tenant with its first owner: with a password the user, without one an invitation
     * which is sent to them. Fails with `tenant_exists` if the tenant has users.
     */
    createTenant(
        tenantId: string,
        owner: { email: string; password?: string } & AdminProfileInput<T>
    ): Promise<{ userId: string } | { inviteId: string }>;
    /** without a password, the user sets one with "forgot password" or logs in with a provider */
    createUser(
        tenantId: string,
        input: {
            email: string;
            password?: string;
            /** default are the `defaultRoles` */
            roles?: RoleOf<T>[];
            /** default false */
            emailVerified?: boolean;
        } & AdminProfileInput<T>
    ): Promise<User<T>>;
    getUser(tenantId: string, userId: string): Promise<User<T> | null>;
    getUserByEmail(tenantId: string, email: string): Promise<User<T> | null>;
    updateUser(tenantId: string, userId: string, input: AdminProfileInput<T>): Promise<User<T>>;
    setRoles(tenantId: string, userId: string, roles: RoleOf<T>[]): Promise<User<T>>;
    /** also ends all sessions of the user */
    setPassword(tenantId: string, userId: string, password: string): Promise<void>;
    /** also ends all sessions of the user */
    disableUser(tenantId: string, userId: string): Promise<void>;
    enableUser(tenantId: string, userId: string): Promise<void>;
    /** deletes the user and removes their personal data. Can be called again if it failed */
    deleteUser(tenantId: string, userId: string): Promise<void>;
    /** for users who lost their authenticator app and their recovery codes */
    disableTwoFactor(tenantId: string, userId: string): Promise<void>;
    revokeSessions(tenantId: string, userId: string): Promise<void>;
    invite(
        tenantId: string,
        input: { email: string; roles: RoleOf<T>[] }
    ): Promise<{ inviteId: string }>;
    revokeInvite(tenantId: string, inviteId: string): Promise<void>;
}

type CallArgs<T extends AuthTypes, E extends AuthEndpoint> = [AuthApi<T>[E]["input"]] extends [void]
    ? [input: undefined, options: { headers: HeadersLike; tenantId?: string }]
    : [input: AuthApi<T>[E]["input"], options: { headers: HeadersLike; tenantId?: string }];

export interface AuthServer<T extends AuthTypes = AuthTypes> {
    /** where the handlers are served, the option `basePath` */
    basePath: string;
    /** the HTTP API, to be served as a catch-all route under `basePath` */
    handlers: {
        GET: (request: Request) => Promise<Response>;
        POST: (request: Request) => Promise<Response>;
    };
    /**
     * The session of a request, or null. Takes the request or its headers. It is checked against
     * the database, and also found if only the refresh cookie is still valid.
     */
    getSession(
        requestOrHeaders: Request | HeadersLike,
        options?: {
            /** instead of the `tenant` of the options, e.g. from a path param */
            tenantId?: string;
        }
    ): Promise<Session<T> | null>;
    /**
     * An endpoint of the HTTP API as a function, e.g. for server actions. Returns the cookies to
     * set. Throws an `AuthError` if it fails. There is no CSRF check, that is up to the caller.
     */
    call<E extends AuthEndpoint>(
        endpoint: E,
        ...args: CallArgs<T, E>
    ): Promise<{ data: AuthApi<T>[E]["output"]; cookies: AuthCookie[] }>;
    /**
     * For middleware, e.g. `proxy.ts` of Next.js: renews an expired access token with the refresh
     * cookie. `next` gets the headers to continue the request with, its response gets the cookies.
     */
    withFreshSession<R extends Response>(
        request: Request,
        next: (requestHeaders: Headers) => R | Promise<R>
    ): Promise<R>;
    admin: AuthAdmin<T>;
}

/** the implementation behind AuthServer, without the types of a definition */
export interface AuthServerImpl {
    handle(request: Request): Promise<Response>;
    getSession: AuthServer["getSession"];
    call(
        endpoint: AuthEndpoint,
        input: unknown,
        options: { headers: HeadersLike; tenantId?: string }
    ): Promise<{ data: unknown; cookies: AuthCookie[] }>;
    withFreshSession: AuthServer["withFreshSession"];
    admin: AuthAdmin;
}

export function newAuthServer<T extends AuthTypes>(
    definition: DefinitionInfo,
    sq: SequentialInstance,
    options: AuthServerOptions<T>
): AuthServer<T> {
    // Imported dynamically: what calls this might be reachable from the workflow of sequential,
    // whose sandbox cannot load node modules.
    let loading: Promise<AuthServerImpl> | undefined;
    const load = () =>
        (loading ??= import("./server/server")
            .then(({ newServer }) =>
                newServer(definition, sq as unknown as Sq, options as unknown as AuthServerOptions)
            )
            .catch(error => {
                loading = undefined;
                throw error;
            }));

    const handler = async (request: Request) => (await load()).handle(request);
    const admin = new Proxy({} as AuthAdmin, {
        get:
            (_, name) =>
            async (...args: unknown[]) => {
                const implementation = (await load()).admin;
                return (implementation[name as keyof AuthAdmin] as (...a: unknown[]) => unknown)(
                    ...args
                );
            },
    });

    return {
        basePath: (options.basePath ?? "/api/auth").replace(/\/+$/, ""),
        handlers: { GET: handler, POST: handler },
        getSession: async (
            requestOrHeaders: Request | HeadersLike,
            options?: { tenantId?: string }
        ) => (await load()).getSession(requestOrHeaders, options),
        call: async (
            endpoint: AuthEndpoint,
            input: unknown,
            options: { headers: HeadersLike; tenantId?: string }
        ) => (await load()).call(endpoint, input, options),
        withFreshSession: async <R extends Response>(
            request: Request,
            next: (headers: Headers) => R | Promise<R>
        ) => (await load()).withFreshSession(request, next),
        admin,
    } as unknown as AuthServer<T>;
}
