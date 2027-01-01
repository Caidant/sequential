import type { SsoProvider } from "@/providers";
import { OWNER_ROLE } from "@/schema/scopes";
import { type UserFieldInfo } from "@/schema/userFields";
import type { User } from "@/shared/types";
import type { AuthEmail, AuthPages, AuthServerOptions, AuthTtls, RateLimits } from "./options";

/** what `defineAuth` knows */
const RESERVED_CLAIMS = [
    "tenantId",
    "sub",
    "sid",
    "scopes",
    // sequential would skip all permissions
    "superuser",
    "exp",
    "iat",
    "nbf",
    "iss",
    "aud",
    "jti",
];

export interface DefinitionInfo {
    /** all scopes, of the app and of the package */
    scopes: readonly string[];
    assignableScopes: readonly string[];
    /** the roles of the code with their scopes, `owner` has all scopes */
    roles: Readonly<Record<string, readonly string[]>>;
    userFields: Readonly<Record<string, UserFieldInfo>>;
}

const DAY = 86_400;

const DEFAULT_TTLS: AuthTtls = {
    accessToken: 300,
    session: 30 * DAY,
    registration: DAY,
    passwordReset: 3600,
    invite: 7 * DAY,
    emailChange: 3600,
    twoFactor: 300,
    twoFactorSetup: 600,
    sso: 600,
    recentLogin: 600,
};

const DEFAULT_PAGES: AuthPages = {
    signIn: "/login",
    twoFactor: "/login/two-factor",
    twoFactorSetup: "/login/two-factor-setup",
    verifyEmail: "/register/confirm",
    resetPassword: "/reset-password",
    invite: "/invite",
    changeEmail: "/confirm-email",
};

const DEFAULT_RATE_LIMITS: RateLimits = {
    login: { max: 10, windowSeconds: 15 * 60 },
    loginPerEmail: { max: 50, windowSeconds: 15 * 60 },
    loginPerIp: { max: 100, windowSeconds: 15 * 60 },
    verifyPerUser: { max: 10, windowSeconds: 15 * 60 },
    emailPerAddress: { max: 5, windowSeconds: 3600 },
    emailPerIp: { max: 30, windowSeconds: 3600 },
    tokenPerIp: { max: 60, windowSeconds: 15 * 60 },
};

export interface Config {
    definition: DefinitionInfo;
    secret: string;
    jwtSecret: string;
    basePath: string;
    redis: { url: string; token: string | undefined };
    registration: "open" | "invite";
    defaultRoles: string[];
    providers: SsoProvider[];
    ttl: AuthTtls;
    minPasswordLength: number;
    cookies: { accessToken: string; refreshToken: string; domain: string | undefined };
    rateLimits: RateLimits;
    minResponseMs: number;
    trustedOrigins: string[];
    baseUrl: (tenantId: string) => URL;
    pageUrl: (tenantId: string, page: keyof AuthPages, params?: Record<string, string>) => URL;
    totpIssuer: (tenantId: string) => string;
    firstUserAllowed: (tenantId: string) => Promise<boolean>;
    /** the claims of the app for the access token of a user */
    claims: (context: { tenantId: string; user: User }) => Promise<Record<string, unknown>>;
    twoFactorRequired: (context: {
        tenantId: string;
        user: User;
        scopes: string[];
    }) => boolean | Promise<boolean>;
    /** null if it is not known */
    clientIp: (request: Request) => string | null;
    sendEmail: (email: AuthEmail) => Promise<void>;
    onError: (error: unknown) => void;
    resolveTenant: AuthServerOptions["tenant"];
}

function required(name: string, value: string | undefined) {
    if (!value) {
        throw new Error(`the option \`${name}\` of auth.server is required`);
    }

    return value;
}

function defaultClientIp(request: Request, trustedProxies: number) {
    if (trustedProxies === 0) {
        return null;
    }

    const forwarded = request.headers.get("x-forwarded-for");
    if (forwarded === null) {
        return request.headers.get("x-real-ip");
    }

    // every proxy appends to the right, what is left of the trusted ones is made up by anyone
    return forwarded.split(",").at(-trustedProxies)?.trim() || null;
}

/** checked on first use and not when the app is loaded, so that a build works without secrets */
export function resolveConfig(definition: DefinitionInfo, options: AuthServerOptions): Config {
    const secret = required("secret", options.secret);
    const jwtSecret = required("jwtSecret", options.jwtSecret);

    if (secret.length < 32) {
        throw new Error("the option `secret` of auth.server has to be at least 32 characters long");
    }
    if (jwtSecret.length < 32) {
        throw new Error(
            "the option `jwtSecret` of auth.server has to be at least 32 characters long"
        );
    }
    if (secret === jwtSecret) {
        throw new Error("the options `secret` and `jwtSecret` of auth.server have to be different");
    }

    const baseUrlOption = options.baseUrl;
    const baseUrl = (tenantId: string) =>
        new URL(
            required(
                "baseUrl",
                typeof baseUrlOption === "function" ? baseUrlOption(tenantId) : baseUrlOption
            )
        );

    const trustedProxies = options.trustedProxies ?? 1;
    if (!Number.isSafeInteger(trustedProxies) || trustedProxies < 0) {
        throw new Error("the option `trustedProxies` of auth.server has to be a number of proxies");
    }

    const pages: AuthPages = { ...DEFAULT_PAGES, ...definedEntries(options.pages) };
    const providers = options.providers ?? [];
    const ids = new Set<string>();

    for (const provider of providers) {
        if (!/^[a-zA-Z0-9_-]+$/.test(provider.id) || ["link", "unlink"].includes(provider.id)) {
            throw new Error(
                `the provider id '${provider.id}' is invalid, use letters, numbers, '_' and '-'`
            );
        }
        if (ids.has(provider.id)) {
            throw new Error(`the provider id '${provider.id}' is used twice`);
        }
        ids.add(provider.id);
    }

    const defaultRoles = options.defaultRoles ?? ["member"];

    for (const role of defaultRoles) {
        if (!Object.hasOwn(definition.roles, role) || role === OWNER_ROLE) {
            throw new Error(
                `the default role '${role}' of auth.server has to be a role of the definition, and not '${OWNER_ROLE}'`
            );
        }
    }

    const ttl = { ...DEFAULT_TTLS, ...definedEntries(options.ttl) };

    for (const [name, value] of Object.entries(ttl)) {
        if (!Number.isSafeInteger(value) || value < 1) {
            throw new Error(
                `the option \`ttl.${name}\` of auth.server has to be a positive number of seconds`
            );
        }
    }

    return {
        definition,
        secret,
        jwtSecret,
        basePath: (options.basePath ?? "/api/auth").replace(/\/+$/, ""),
        redis: { url: required("redis.url", options.redis?.url), token: options.redis.token },
        registration: options.registration ?? "invite",
        defaultRoles,
        providers,
        ttl,
        minPasswordLength: options.password?.minLength ?? 8,
        cookies: {
            accessToken: options.cookies?.accessToken ?? "sequential-token",
            refreshToken: options.cookies?.refreshToken ?? "sequential-refresh",
            domain: options.cookies?.domain,
        },
        rateLimits: { ...DEFAULT_RATE_LIMITS, ...definedEntries(options.rateLimits) },
        minResponseMs: options.minResponseMs ?? 500,
        trustedOrigins: (options.trustedOrigins ?? []).map(origin => new URL(origin).origin),
        baseUrl,
        pageUrl: (tenantId, page, params = {}) => {
            const url = new URL(
                pages[page].replaceAll("{tenantId}", encodeURIComponent(tenantId)),
                baseUrl(tenantId)
            );

            for (const [name, value] of Object.entries(params)) {
                url.searchParams.set(name, value);
            }

            return url;
        },
        firstUserAllowed: async tenantId => {
            const allowed = options.firstUser ?? false;
            // anything but a clear yes is a no
            return (typeof allowed === "function" ? await allowed(tenantId) : allowed) === true;
        },
        claims: async context => {
            const claims = (await options.claims?.(context as never)) ?? {};

            if (typeof claims !== "object" || claims === null || Array.isArray(claims)) {
                throw new Error("`claims` has to return an object");
            }

            const reserved = Object.keys(claims).find(name => RESERVED_CLAIMS.includes(name));
            if (reserved) {
                throw new Error(`\`claims\` cannot set the reserved claim '${reserved}'`);
            }

            return claims;
        },
        twoFactorRequired: context => {
            const required = options.twoFactor?.required ?? false;
            return typeof required === "function" ? required(context) : required;
        },
        totpIssuer: tenantId => options.totp?.issuer ?? baseUrl(tenantId).hostname,
        clientIp: request =>
            (options.clientIp
                ? options.clientIp(request)
                : defaultClientIp(request, trustedProxies)) || null,
        sendEmail: async email => {
            await options.sendEmail(email);
        },
        onError: options.onError ?? (error => console.error(error)),
        resolveTenant: options.tenant,
    };
}

function definedEntries<T extends object>(value: T | undefined): Partial<T> {
    return Object.fromEntries(
        Object.entries(value ?? {}).filter(([, entry]) => entry !== undefined)
    ) as Partial<T>;
}
