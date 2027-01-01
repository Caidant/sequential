/** the scopes of the package itself, every definition has them */
export const AUTH_SCOPES = {
    /** read the users of the tenant */
    "auth:users:read": { assignable: true },
    /** invite users, read and revoke invitations */
    "auth:users:invite": { assignable: true },
    /** change roles and profiles of other users, disable and enable them */
    "auth:users:update": { assignable: true },
    /** delete other users and their personal data */
    "auth:users:delete": { assignable: true },
    /** read the runtime roles */
    "auth:roles:read": { assignable: true },
    /** create, change and delete runtime roles */
    "auth:roles:manage": { assignable: true },
    /** only owners have it, which keeps everyone else from modifying them */
    "auth:owner": { assignable: false },
} as const;

export type AuthScope = keyof typeof AUTH_SCOPES;

export interface ScopeDefinition {
    /** whether tenants can put the scope into the roles they create at runtime, default false */
    assignable?: boolean;
}

export interface RoleDefinition<Scope extends string = string> {
    scopes: readonly Scope[];
}

export const OWNER_ROLE = "owner";

export type DefaultRoleName = "owner" | "admin" | "member";
