// Nothing here may import node modules statically: the module of the app which calls `defineAuth`
// is reachable from the workflow of sequential, whose sandbox cannot load them.
export { defineAuth } from "./schema/define";
export type { AuthDefinition } from "./schema/define";
export { AUTH_SCOPES } from "./schema/scopes";
export type { AuthScope, DefaultRoleName, RoleDefinition, ScopeDefinition } from "./schema/scopes";
export type { UserFieldDefinition, UserFieldType, UserFieldsDefinition } from "./schema/userFields";
export { github, google, microsoft, oidc } from "./providers";
export type { GithubProvider, OidcProvider, SsoProvider } from "./providers";
export { AuthError, isAuthError } from "./shared/errors";
export type { AuthErrorCode } from "./shared/errors";
export type {
    AdminProfileInput,
    AuthApi,
    AuthEndpoint,
    AuthTypes,
    ClientSession,
    IdentitiesInfo,
    LoginResult,
    ProfileInput,
    ProviderInfo,
    Reauthentication,
    RoleInfo,
    RoleOf,
    RolesInfo,
    ScopeOf,
    SessionInfo,
    TypesOf,
    User,
} from "./shared/types";
export type { AuthAdmin, AuthServer, HeadersLike, SequentialInstance, Session } from "./server";
export type {
    AuthEmail,
    AuthEmailType,
    AuthPages,
    AuthServerOptions,
    AuthTtls,
    RateLimit,
    RateLimits,
} from "./server/options";
export type { AuthCookie } from "./server/cookies";
