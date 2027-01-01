// Only settings, so that they can be imported anywhere. The logins happen in server/sso.ts.

interface ProviderBase {
    /** part of the urls, and stored with the accounts which are linked. Never change it */
    id: string;
    /** shown to users */
    name: string;
    clientId: string;
    clientSecret: string;
    scopes: readonly string[];
    /**
     * Whether a login with a verified email address is connected to the existing user with that
     * address. Only for providers which nobody else can make assert an address.
     */
    autoLink: boolean;
}

export interface OidcProvider extends ProviderBase {
    kind: "oidc";
    issuer: string;
    clientAuth: "client_secret_post" | "client_secret_basic";
    /**
     * How it is decided whether the email address is verified:
     * "claim" by `email_verified`, "microsoft" by the Microsoft tenant, "never" not at all
     */
    emailVerification: "claim" | "microsoft" | "never";
    /** Microsoft only: the email claim counts as verified also without `xms_edov` */
    trustEmail?: boolean;
}

export interface GithubProvider extends ProviderBase {
    kind: "github";
    endpoints: {
        issuer: string;
        authorize: string;
        token: string;
        user: string;
        emails: string;
    };
}

export type SsoProvider = OidcProvider | GithubProvider;

interface Credentials {
    clientId: string | undefined;
    clientSecret: string | undefined;
}

interface CommonOptions extends Credentials {
    id?: string;
    name?: string;
    scopes?: readonly string[];
    autoLink?: boolean;
}

const OIDC_SCOPES = ["openid", "email", "profile"] as const;

// missing environment variables are reported when the provider is used, so that a build works
// without them
const credentials = ({ clientId, clientSecret }: Credentials) => ({
    clientId: clientId ?? "",
    clientSecret: clientSecret ?? "",
});

export function google(options: CommonOptions): OidcProvider {
    return {
        kind: "oidc",
        id: options.id ?? "google",
        name: options.name ?? "Google",
        ...credentials(options),
        scopes: options.scopes ?? OIDC_SCOPES,
        autoLink: options.autoLink ?? true,
        issuer: "https://accounts.google.com",
        clientAuth: "client_secret_post",
        emailVerification: "claim",
    };
}

const MICROSOFT_MULTI_TENANTS = ["common", "organizations", "consumers"];

export function microsoft(
    options: CommonOptions & {
        /**
         * The id of the Entra tenant whose users may log in, or "common", "organizations" or
         * "consumers" for users of any. Default "common"
         */
        tenant?: string;
        /**
         * Believe the email claim of the users of `tenant`, also without `xms_edov`. Only if
         * nobody can put an address into that directory which is not theirs. Ignored for
         * "common", "organizations" and "consumers". Default false
         */
        trustEmail?: boolean;
    }
): OidcProvider {
    const tenant = options.tenant ?? "common";
    const multiTenant = MICROSOFT_MULTI_TENANTS.includes(tenant.toLowerCase());

    return {
        kind: "oidc",
        id: options.id ?? "microsoft",
        name: options.name ?? "Microsoft",
        ...credentials(options),
        scopes: options.scopes ?? OIDC_SCOPES,
        // the admin of an Entra tenant can put any address into the email claim of their users
        autoLink: multiTenant ? false : (options.autoLink ?? false),
        trustEmail: !multiTenant && (options.trustEmail ?? false),
        issuer: `https://login.microsoftonline.com/${tenant}/v2.0`,
        clientAuth: "client_secret_post",
        emailVerification: "microsoft",
    };
}

export function github(
    options: CommonOptions & {
        /** for GitHub Enterprise Server, e.g. "https://github.example.com" */
        url?: string;
        /** of the REST API, default is derived from `url` */
        apiUrl?: string;
    }
): GithubProvider {
    const url = (options.url ?? "https://github.com").replace(/\/+$/, "");
    const api = (
        options.apiUrl ?? (options.url ? `${url}/api/v3` : "https://api.github.com")
    ).replace(/\/+$/, "");

    return {
        kind: "github",
        id: options.id ?? "github",
        name: options.name ?? "GitHub",
        ...credentials(options),
        scopes: options.scopes ?? ["read:user", "user:email"],
        autoLink: options.autoLink ?? true,
        endpoints: {
            issuer: `${url}/login/oauth`,
            authorize: `${url}/login/oauth/authorize`,
            token: `${url}/login/oauth/access_token`,
            user: `${api}/user`,
            emails: `${api}/user/emails`,
        },
    };
}

export function oidc(
    options: CommonOptions & {
        id: string;
        name: string;
        /** the issuer url, its `/.well-known/openid-configuration` is loaded */
        issuer: string;
        /** default "client_secret_post" */
        clientAuth?: "client_secret_post" | "client_secret_basic";
        /**
         * Whether `email_verified: true` of the provider is believed, which is needed to register
         * and to link by email. Default true
         */
        trustEmail?: boolean;
    }
): OidcProvider {
    const trustEmail = options.trustEmail ?? true;

    return {
        kind: "oidc",
        id: options.id,
        name: options.name,
        ...credentials(options),
        scopes: options.scopes ?? OIDC_SCOPES,
        autoLink: trustEmail && (options.autoLink ?? true),
        issuer: options.issuer,
        clientAuth: options.clientAuth ?? "client_secret_post",
        emailVerification: trustEmail ? "claim" : "never",
    };
}
