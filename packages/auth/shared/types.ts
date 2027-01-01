import type { AuthScope, DefaultRoleName } from "@/schema/scopes";
import type {
    SelfWritableFieldValues,
    UserFieldsDefinition,
    UserFieldValues,
} from "@/schema/userFields";

/** what the types of the server and of the client are derived from, `typeof auth` has it */
export interface AuthTypes {
    scope: string;
    codeRole: string;
    fields: UserFieldsDefinition;
}

export type TypesOf<Definition> = Definition extends { $types?: infer T extends AuthTypes }
    ? T
    : AuthTypes;

export type ScopeOf<T extends AuthTypes> = T["scope"] | AuthScope;

/** the name of a role of the code, or the id of a runtime role */
export type RoleOf<T extends AuthTypes> = T["codeRole"] | DefaultRoleName | (string & {});

export type User<T extends AuthTypes = AuthTypes> = {
    id: string;
    email: string;
    name: string | null;
    roles: RoleOf<T>[];
    disabled: boolean;
    emailVerified: boolean;
    twoFactorEnabled: boolean;
    /** ISO date */
    createdAt: string;
} & UserFieldValues<T["fields"]>;

export type ProfileInput<T extends AuthTypes = AuthTypes> = {
    name?: string | null;
    /** the custom fields which users can set themselves */
    fields?: SelfWritableFieldValues<T["fields"]>;
};

/** like ProfileInput, with the fields which only admins can set */
export type AdminProfileInput<T extends AuthTypes = AuthTypes> = {
    name?: string | null;
    fields?: Partial<UserFieldValues<T["fields"]>>;
};

/** the session as the client gets it */
export interface ClientSession<T extends AuthTypes = AuthTypes> {
    id: string;
    tenantId: string;
    user: User<T>;
    scopes: ScopeOf<T>[];
    /** seconds until the access token expires, 0 if there is none */
    expiresIn: number;
}

export type LoginResult<T extends AuthTypes = AuthTypes> =
    | { status: "ok"; session: ClientSession<T> }
    | {
          status: "two_factor_required";
          /** to be sent back with the code */
          challenge: string;
      }
    | {
          /** two-factor authentication is required for the user, and they have none yet */
          status: "two_factor_setup_required";
          /** to be sent to `2fa/setup` and `2fa/enable`, which logs the user in */
          challenge: string;
      };

export interface Reauthentication {
    password?: string;
    /** a code of the authenticator app, or a recovery code */
    code?: string;
}

export interface SessionInfo {
    id: string;
    userAgent: string | null;
    createdAt: string;
    expiresAt: string;
    /** whether it is the session of this request */
    current: boolean;
}

export interface IdentitiesInfo {
    hasPassword: boolean;
    /** the ids of the providers which are linked */
    providers: string[];
}

export interface ProviderInfo {
    id: string;
    name: string;
}

export interface RoleInfo<T extends AuthTypes = AuthTypes> {
    /** what `user.roles` contains: the name of a role of the code, or the id of a runtime role */
    id: string;
    name: string;
    scopes: ScopeOf<T>[];
    /** defined in the code of the app, and cannot be changed at runtime */
    builtIn: boolean;
}

export interface RolesInfo<T extends AuthTypes = AuthTypes> {
    roles: RoleInfo<T>[];
    /** the scopes which runtime roles can have */
    assignableScopes: ScopeOf<T>[];
}

type Ok = { status: "ok" };

/**
 * The HTTP API: path and method, what is sent and what comes back. The handler, `authServer.call`
 * and the client are typed by it.
 */
export interface AuthApi<T extends AuthTypes = AuthTypes> {
    "GET session": { input: void; output: { session: ClientSession<T> | null } };
    "GET providers": { input: void; output: { providers: ProviderInfo[] } };
    "GET sessions": { input: void; output: { sessions: SessionInfo[] } };
    "GET identities": { input: void; output: IdentitiesInfo };
    "GET roles": { input: void; output: RolesInfo<T> };
    "GET first-user": { input: void; output: { available: boolean } };

    "POST refresh": { input: void; output: { session: ClientSession<T> } };
    "POST login": { input: { email: string; password: string }; output: LoginResult<T> };
    "POST logout": { input: void; output: Ok };
    "POST logout-all": { input: void; output: Ok };
    "POST sessions/revoke": { input: { sessionId: string }; output: Ok };

    "POST first-user": {
        input: { email: string; password: string } & ProfileInput<T>;
        output: LoginResult<T>;
    };

    "POST register": {
        input: { email: string } & ProfileInput<T>;
        output: Ok;
    };
    "POST register/confirm": {
        input: { token: string; password: string };
        output: LoginResult<T>;
    };

    "POST password/forgot": { input: { email: string }; output: Ok };
    "POST password/reset": { input: { token: string; password: string }; output: Ok };
    "POST password/change": {
        input: {
            currentPassword: string;
            password: string;
            /** needed if the user has two-factor authentication */
            code?: string;
        };
        output: { status: "ok"; session: ClientSession<T> };
    };

    "POST email/change": { input: { email: string } & Reauthentication; output: Ok };
    "POST email/confirm": { input: { token: string }; output: Ok };
    "POST profile": { input: ProfileInput<T>; output: { user: User<T> } };

    "POST 2fa/verify": {
        input: {
            code: string;
            /** can be left out after a login with a provider, it is in a cookie then */
            challenge?: string;
        };
        output: LoginResult<T>;
    };
    "POST 2fa/setup": {
        input: Reauthentication & {
            /** of a `two_factor_setup_required` login. Not needed after a login with a provider */
            challenge?: string;
        };
        output: { secret: string; uri: string };
    };
    "POST 2fa/enable": {
        input: {
            code: string;
            /** of a `two_factor_setup_required` login. Not needed after a login with a provider */
            challenge?: string;
        };
        output: { recoveryCodes: string[]; session: ClientSession<T> };
    };
    "POST 2fa/disable": { input: Reauthentication; output: Ok };
    "POST 2fa/recovery-codes": { input: Reauthentication; output: { recoveryCodes: string[] } };

    "POST sso/link": {
        input: { provider: string; returnTo?: string } & Reauthentication;
        output: { url: string };
    };
    "POST sso/unlink": { input: { provider: string } & Reauthentication; output: Ok };

    "POST invites": {
        input: { email: string; roles: RoleOf<T>[] };
        output: { inviteId: string };
    };
    "POST invites/revoke": { input: { inviteId: string }; output: Ok };
    "POST invites/lookup": {
        input: { token: string };
        output: { email: string; roles: RoleOf<T>[]; expiresAt: string };
    };
    "POST invites/accept": {
        input: { token: string; password: string } & ProfileInput<T>;
        output: LoginResult<T>;
    };

    "POST users/update": {
        input: { userId: string } & AdminProfileInput<T>;
        output: { user: User<T> };
    };
    "POST users/roles": {
        input: { userId: string; roles: RoleOf<T>[] };
        output: { user: User<T> };
    };
    "POST users/disable": { input: { userId: string }; output: Ok };
    "POST users/enable": { input: { userId: string }; output: Ok };
    "POST users/delete": { input: { userId: string }; output: Ok };

    "POST roles": {
        input: { name: string; scopes: ScopeOf<T>[] };
        output: { role: RoleInfo<T> };
    };
    "POST roles/update": {
        input: { id: string; name?: string; scopes?: ScopeOf<T>[] };
        output: { role: RoleInfo<T> };
    };
    "POST roles/delete": { input: { id: string }; output: Ok };
}

export type AuthEndpoint = keyof AuthApi;
