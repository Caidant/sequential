import type { SsoProvider } from "@/providers";
import type { AuthTypes, RoleOf, ScopeOf, User } from "@/shared/types";

interface EmailBase {
    tenantId: string;
    /** the address to send the email to */
    to: string;
}

/** an email which the app has to render and send */
export type AuthEmail =
    | (EmailBase & {
          /** someone registered with this address, the link creates the user */
          type: "verifyEmail";
          url: string;
          token: string;
          name: string | null;
          expiresAt: Date;
      })
    | (EmailBase & {
          /** someone tried to register with, or to change their address to, the address of a user */
          type: "accountExists";
          /** the login page */
          url: string;
      })
    | (EmailBase & {
          type: "resetPassword";
          url: string;
          token: string;
          name: string | null;
          expiresAt: Date;
      })
    | (EmailBase & {
          type: "invite";
          url: string;
          token: string;
          roles: string[];
          /** null if the invitation was created by trusted code */
          invitedBy: { id: string; email: string; name: string | null } | null;
          expiresAt: Date;
      })
    | (EmailBase & {
          /** `to` is the new address of a user, the link confirms it */
          type: "changeEmail";
          url: string;
          token: string;
          name: string | null;
          expiresAt: Date;
      })
    | (EmailBase & {
          /** `to` is the previous address of a user, whose address was changed */
          type: "emailChanged";
          /** the login page */
          url: string;
          name: string | null;
          newEmail: string;
      });

export type AuthEmailType = AuthEmail["type"];

export interface RateLimit {
    /** how many attempts there can be in the window */
    max: number;
    windowSeconds: number;
}

export interface RateLimits {
    /** logins with one email address from one IP, reset by a successful login */
    login: RateLimit;
    /** logins with one email address, from all IPs */
    loginPerEmail: RateLimit;
    /** logins from one IP, with all email addresses */
    loginPerIp: RateLimit;
    /** wrong or right codes and passwords of one user: second factor and reauthentication */
    verifyPerUser: RateLimit;
    /** emails of one kind to one address. Over it, nothing is sent */
    emailPerAddress: RateLimit;
    /** emails which one IP can cause */
    emailPerIp: RateLimit;
    /** links which are opened from one IP: confirmations, resets and invitations */
    tokenPerIp: RateLimit;
}

export interface AuthPages {
    /** also where failed logins with a provider end up, with `?error=<code>` */
    signIn: string;
    /** where a login with a provider goes if the user has two-factor authentication */
    twoFactor: string;
    /** where a login with a provider goes if the user has to set up two-factor authentication */
    twoFactorSetup: string;
    /** gets `?token=` and calls `register/confirm` */
    verifyEmail: string;
    /** gets `?token=` and calls `password/reset` */
    resetPassword: string;
    /** gets `?token=` and calls `invites/accept`, or starts a login with a provider */
    invite: string;
    /** gets `?token=` and calls `email/confirm` */
    changeEmail: string;
}

export interface AuthTtls {
    /** seconds, default 300 */
    accessToken: number;
    /** seconds until a user has to log in again, default 30 days */
    session: number;
    /** seconds the link of a registration is valid, default 1 day */
    registration: number;
    /** default 1 hour */
    passwordReset: number;
    /** default 7 days */
    invite: number;
    /** default 1 hour */
    emailChange: number;
    /** seconds to enter the second factor after the first, default 300 */
    twoFactor: number;
    /** seconds to set up a required second factor after the first, default 600 */
    twoFactorSetup: number;
    /** seconds to come back from a provider, default 600 */
    sso: number;
    /**
     * seconds after a login in which users without password and second factor can change what
     * needs a reauthentication, default 600
     */
    recentLogin: number;
}

export interface AuthServerOptions<T extends AuthTypes = AuthTypes> {
    /**
     * Random, at least 32 characters. Passwords, stored secrets and all tokens except the access
     * tokens depend on it. Different from `jwtSecret`
     */
    secret: string | undefined;
    /** signs the access tokens. The same as `auth.jwtSecret` of sequential */
    jwtSecret: string | undefined;
    /** the url of the app, e.g. "https://app.example.com", or a function for one per tenant */
    baseUrl: string | undefined | ((tenantId: string) => string);
    /** where the handlers are served, default "/api/auth" */
    basePath?: string;
    /** for rate limits and single use codes. `redis://`, `rediss://` or the url of Upstash http */
    redis: {
        url: string | undefined;
        /** for Upstash http */
        token?: string | undefined;
    };
    /** the tenant of a request, null if it has none */
    tenant: (request: Request) => string | null | undefined | Promise<string | null | undefined>;
    /** "open": everyone can register. "invite": only who is invited. Default "invite" */
    registration?: "open" | "invite";
    /**
     * Whether a tenant which never had a user lets whoever comes first register as its owner,
     * without any verification. Also creates the tenant if it does not exist, so for a `tenant`
     * which comes from the request, use a function which knows the ids. Default false
     */
    firstUser?: boolean | ((tenantId: string) => boolean | Promise<boolean>);
    /** the roles of users who register themselves, default ["member"] */
    defaultRoles?: RoleOf<T>[];
    /**
     * More claims for the access token, for `restrict` of projections, e.g. `{ org: { ids: ["o1"] } }`.
     * Called whenever a token is issued, which is at least every `ttl.accessToken`, and by `getSession`.
     * The names `tenantId`, `sub`, `sid`, `scopes`, `superuser`, `exp`, `iat`, `nbf`, `iss`, `aud` and
     * `jti` are reserved
     */
    claims?: (context: {
        tenantId: string;
        user: User<T>;
    }) => Record<string, unknown> | Promise<Record<string, unknown>>;
    /** renders and sends an email */
    sendEmail: (email: AuthEmail) => Promise<void> | void;
    providers?: SsoProvider[];
    /**
     * The pages of the app, as paths on `baseUrl`. `{tenantId}` is replaced by the id of the
     * tenant
     */
    pages?: Partial<AuthPages>;
    ttl?: Partial<AuthTtls>;
    password?: {
        /** default 8 */
        minLength?: number;
    };
    cookies?: {
        /** default "sequential-token", which sequential reads */
        accessToken?: string;
        /** default "sequential-refresh" */
        refreshToken?: string;
        /** to share the cookies with subdomains, by default they belong to the host */
        domain?: string;
    };
    twoFactor?: {
        /**
         * Whether users have to use two-factor authentication, for all or decided per user. Who
         * has to and has none yet sets it up to log in. Asked whenever a session is created or
         * checked, so a function has to be fast. Default false
         */
        required?:
            | boolean
            | ((context: {
                  tenantId: string;
                  user: User<T>;
                  scopes: ScopeOf<T>[];
              }) => boolean | Promise<boolean>);
    };
    totp?: {
        /** shown in authenticator apps, default is the host of `baseUrl` */
        issuer?: string;
    };
    rateLimits?: Partial<RateLimits>;
    /**
     * How many proxies in front of the app append the address they got the request from to
     * `x-forwarded-for`. The IP for the rate limits is the entry of the outermost of them, what is
     * left of it comes from the client. 0 ignores the header. Default 1
     */
    trustedProxies?: number;
    /** The IP of a request, for rate limits. Instead of reading it from `x-forwarded-for` */
    clientIp?: (request: Request) => string | null;
    /** origins besides the one of `baseUrl` which may send requests, e.g. "https://admin.example.com" */
    trustedOrigins?: string[];
    /**
     * The least milliseconds `register` and `password/forgot` take, so that their duration does
     * not tell whether a user exists. Default 500
     */
    minResponseMs?: number;
    /** unexpected errors, the client only gets `internal_error`. Default `console.error` */
    onError?: (error: unknown) => void;
}
