import type { ProjectionPermissions } from "@caidant/sequential";
import {
    defaultValueOf,
    type TypeOfUserField,
    type UserFieldInfo,
    type UserFieldsDefinition,
} from "./userFields";

type AuthProjection<
    Name extends string,
    Fields extends Record<string, any>,
    Index extends string,
    Permissions extends ProjectionPermissions,
> = {
    name: Name;
    dataTableName: string;
    fields: Fields;
    index: Index[];
    upsert: Record<string, string>;
    delete: Record<string, string>;
    gdpr?: Readonly<Record<string, unknown>>;
    permissions?: Permissions;
    logic: (event: any, current: any) => any;
};

type IndexedUserFieldNames<F extends UserFieldsDefinition> = {
    [K in keyof F & string]: F[K] extends { index: true } ? K : never;
}[keyof F & string];

type UsersProjection<F extends UserFieldsDefinition> = AuthProjection<
    "authUsers",
    {
        email: "String";
        name: "String|Null";
        roles: { elementType: "String" };
        disabled: "Boolean";
        emailVerified: "Boolean";
        twoFactorEnabled: "Boolean";
        createdAt: "String";
    } & { -readonly [K in keyof F]: TypeOfUserField<F[K]> },
    | "email"
    | "name"
    | "roles"
    | "disabled"
    | "emailVerified"
    | "createdAt"
    | IndexedUserFieldNames<F>,
    { read: ["auth:users:read"] }
>;

type UserHistoryProjection = AuthProjection<
    "authUserHistory",
    { createdAt: "String" },
    "createdAt",
    Record<never, never>
>;

type CredentialsProjection = AuthProjection<
    "authCredentials",
    {
        passwordHash: "String|Null";
        credentialVersion: "Int";
        totpSecret: "String|Null";
        totpPendingSecret: "String|Null";
        recoveryCodes: { elementType: "String" };
        identities: { elementType: "String" };
    },
    "identities",
    Record<never, never>
>;

type SessionsProjection = AuthProjection<
    "authSessions",
    {
        userId: "ID";
        tokenHash: "String";
        userAgent: "String|Null";
        createdAt: "String";
        expiresAt: "String";
    },
    "userId" | "expiresAt",
    Record<never, never>
>;

type RolesProjection = AuthProjection<
    "authRoles",
    {
        name: "String";
        scopes: { elementType: "String" };
    },
    "name",
    { read: ["auth:roles:read", "auth:users:invite", "auth:users:update"] }
>;

type InvitesProjection = AuthProjection<
    "authInvites",
    {
        email: "String";
        roles: { elementType: "String" };
        invitedBy: "ID|Null";
        createdAt: "String";
        expiresAt: "String";
    },
    "email" | "createdAt" | "expiresAt",
    { read: ["auth:users:invite"] }
>;

export type AuthProjections<F extends UserFieldsDefinition> = [
    UsersProjection<F>,
    CredentialsProjection,
    SessionsProjection,
    RolesProjection,
    InvitesProjection,
    UserHistoryProjection,
];

/** FNV-1a. It only has to be stable and to differ for different fields */
function hash(input: string) {
    let value = 0xcbf29ce484222325n;

    for (let index = 0; index < input.length; index++) {
        value ^= BigInt(input.charCodeAt(index));
        value = BigInt.asUintN(64, value * 0x100000001b3n);
    }

    return value.toString(16).padStart(16, "0");
}

/** the table of the users is another one for other custom fields, as it has other columns */
function usersTableName(userFields: Record<string, UserFieldInfo>) {
    const names = Object.keys(userFields).sort();
    if (!names.length) {
        return "auth_users_v1";
    }

    const signature = names.map(name => [name, userFields[name]!.type, userFields[name]!.index]);
    return `auth_users_v1_${hash(JSON.stringify(signature))}`;
}

// `logic` has to be pure and must not change without a new `dataTableName`

export function newAuthProjections<F extends UserFieldsDefinition>(
    userFields: Record<string, UserFieldInfo>
): AuthProjections<F> {
    const fieldNames = Object.keys(userFields);
    const fieldDefaults = Object.fromEntries(
        fieldNames.map(name => [name, defaultValueOf(userFields[name]!)])
    );
    const customFields = (current: any, values: any) =>
        Object.fromEntries(
            fieldNames.map(name => [
                name,
                values?.[name] !== undefined
                    ? values[name]
                    : current
                      ? current[name]
                      : fieldDefaults[name],
            ])
        );

    const users = {
        name: "authUsers",
        dataTableName: usersTableName(userFields),
        fields: {
            email: "String",
            name: "String|Null",
            roles: { elementType: "String" },
            disabled: "Boolean",
            emailVerified: "Boolean",
            twoFactorEnabled: "Boolean",
            createdAt: "String",
            ...Object.fromEntries(fieldNames.map(name => [name, userFields[name]!.type])),
        },
        index: [
            "email",
            "name",
            "roles",
            "disabled",
            "emailVerified",
            "createdAt",
            ...fieldNames.filter(name => userFields[name]!.index),
        ],
        upsert: {
            AuthUserCreated: "userId",
            AuthUserUpdated: "userId",
            AuthUserRolesChanged: "userId",
            AuthUserDisabled: "userId",
            AuthUserEnabled: "userId",
            AuthEmailChanged: "userId",
            AuthEmailVerified: "userId",
            AuthTwoFactorEnabled: "userId",
            AuthTwoFactorDisabled: "userId",
        },
        delete: { AuthUserDeleted: "userId" },
        gdpr: { email: "", name: null, ...fieldDefaults },
        permissions: { read: ["auth:users:read"] },
        logic: (event: any, current: any) => {
            const payload = event.payloadFields;
            const row = {
                email: "",
                name: null,
                roles: [],
                disabled: false,
                emailVerified: false,
                twoFactorEnabled: false,
                createdAt: "",
                ...current,
                ...customFields(current, undefined),
            };

            switch (event.name) {
                case "AuthUserCreated":
                    return {
                        ...row,
                        ...customFields(null, payload.fields),
                        email: payload.email,
                        name: payload.name,
                        roles: payload.roles,
                        emailVerified: payload.emailVerified,
                        createdAt: payload.createdAt,
                    };
                case "AuthUserUpdated":
                    return {
                        ...row,
                        ...customFields(row, payload.fields),
                        name: payload.name === undefined ? row.name : payload.name,
                    };
                case "AuthUserRolesChanged":
                    return { ...row, roles: payload.roles };
                case "AuthUserDisabled":
                    return { ...row, disabled: true };
                case "AuthUserEnabled":
                    return { ...row, disabled: false };
                case "AuthEmailChanged":
                    return { ...row, email: payload.email, emailVerified: true };
                case "AuthEmailVerified":
                    return { ...row, emailVerified: true };
                case "AuthTwoFactorEnabled":
                    return { ...row, twoFactorEnabled: true };
                case "AuthTwoFactorDisabled":
                    return { ...row, twoFactorEnabled: false };
                default:
                    return row;
            }
        },
    };

    const credentials = {
        name: "authCredentials",
        dataTableName: "auth_credentials_v1",
        fields: {
            passwordHash: "String|Null",
            credentialVersion: "Int",
            totpSecret: "String|Null",
            totpPendingSecret: "String|Null",
            recoveryCodes: { elementType: "String" },
            identities: { elementType: "String" },
        },
        index: ["identities"],
        upsert: {
            AuthUserCreated: "userId",
            // changes nothing here, but has personal data, which is invalidated through this row
            AuthUserUpdated: "userId",
            AuthEmailChanged: "userId",
            AuthPasswordChanged: "userId",
            AuthTwoFactorSetupStarted: "userId",
            AuthTwoFactorEnabled: "userId",
            AuthTwoFactorDisabled: "userId",
            AuthRecoveryCodesRegenerated: "userId",
            AuthRecoveryCodeUsed: "userId",
            AuthIdentityLinked: "userId",
            AuthIdentityUnlinked: "userId",
            AuthLoggedOutEverywhere: "userId",
            // the same, for the user agent
            AuthSessionCreated: "userId",
        },
        delete: { AuthUserDeleted: "userId" },
        gdpr: {
            passwordHash: null,
            totpSecret: null,
            totpPendingSecret: null,
            recoveryCodes: [],
            identities: [],
        },
        logic: (event: any, current: any) => {
            const payload = event.payloadFields;
            const row = current ?? {
                passwordHash: null,
                credentialVersion: 0,
                totpSecret: null,
                totpPendingSecret: null,
                recoveryCodes: [],
                identities: [],
            };
            const nextVersion = row.credentialVersion + 1;

            switch (event.name) {
                case "AuthUserCreated":
                    return {
                        ...row,
                        passwordHash: payload.passwordHash,
                        credentialVersion: 1,
                        identities: payload.identity === null ? [] : [payload.identity],
                    };
                case "AuthEmailChanged":
                case "AuthLoggedOutEverywhere":
                    return { ...row, credentialVersion: nextVersion };
                case "AuthPasswordChanged":
                    return {
                        ...row,
                        passwordHash: payload.passwordHash,
                        credentialVersion: nextVersion,
                    };
                case "AuthTwoFactorSetupStarted":
                    return { ...row, totpPendingSecret: payload.secret };
                case "AuthTwoFactorEnabled":
                    return {
                        ...row,
                        totpSecret: row.totpPendingSecret,
                        totpPendingSecret: null,
                        recoveryCodes: payload.recoveryCodes,
                        credentialVersion: nextVersion,
                    };
                case "AuthTwoFactorDisabled":
                    return {
                        ...row,
                        totpSecret: null,
                        totpPendingSecret: null,
                        recoveryCodes: [],
                        credentialVersion: nextVersion,
                    };
                case "AuthRecoveryCodesRegenerated":
                    return { ...row, recoveryCodes: payload.recoveryCodes };
                case "AuthRecoveryCodeUsed":
                    return {
                        ...row,
                        recoveryCodes: row.recoveryCodes.filter(
                            (code: string) => code !== payload.code
                        ),
                    };
                case "AuthIdentityLinked":
                    return { ...row, identities: [...row.identities, payload.identity] };
                case "AuthIdentityUnlinked":
                    return {
                        ...row,
                        credentialVersion: nextVersion,
                        identities: row.identities.filter(
                            (identity: string) => identity !== payload.identity
                        ),
                    };
                default:
                    return row;
            }
        },
    };

    const sessions = {
        name: "authSessions",
        dataTableName: "auth_sessions_v1",
        fields: {
            userId: "ID",
            tokenHash: "String",
            userAgent: "String|Null",
            createdAt: "String",
            expiresAt: "String",
        },
        index: ["userId", "expiresAt"],
        upsert: { AuthSessionCreated: "sessionId" },
        delete: { AuthSessionRevoked: "sessionId" },
        gdpr: { userAgent: null },
        logic: (event: any) => ({
            userId: event.payloadFields.userId,
            tokenHash: event.payloadFields.tokenHash,
            userAgent: event.payloadFields.userAgent,
            createdAt: event.payloadFields.createdAt,
            expiresAt: event.payloadFields.expiresAt,
        }),
    };

    const roles = {
        name: "authRoles",
        dataTableName: "auth_roles_v1",
        fields: { name: "String", scopes: { elementType: "String" } },
        index: ["name"],
        upsert: { AuthRoleSaved: "roleId" },
        delete: { AuthRoleDeleted: "roleId" },
        permissions: { read: ["auth:roles:read", "auth:users:invite", "auth:users:update"] },
        logic: (event: any) => ({
            name: event.payloadFields.name,
            scopes: event.payloadFields.scopes,
        }),
    };

    const invites = {
        name: "authInvites",
        dataTableName: "auth_invites_v1",
        fields: {
            email: "String",
            roles: { elementType: "String" },
            invitedBy: "ID|Null",
            createdAt: "String",
            expiresAt: "String",
        },
        index: ["email", "createdAt", "expiresAt"],
        upsert: { AuthInviteCreated: "inviteId" },
        delete: { AuthInviteClosed: "inviteId" },
        gdpr: { email: "" },
        permissions: { read: ["auth:users:invite"] },
        logic: (event: any) => ({
            email: event.payloadFields.email,
            roles: event.payloadFields.roles,
            invitedBy: event.payloadFields.invitedBy,
            createdAt: event.payloadFields.createdAt,
            expiresAt: event.payloadFields.expiresAt,
        }),
    };

    // one row per user there ever was. Nothing deletes them and they have no personal data, so
    // they tell that a tenant had users also once all of them are gone
    const userHistory = {
        name: "authUserHistory",
        dataTableName: "auth_user_history_v1",
        fields: { createdAt: "String" },
        index: ["createdAt"],
        upsert: { AuthUserCreated: "userId" },
        delete: {},
        // nothing here is personal, but sequential wants a setting for events with personal data
        gdpr: { createdAt: "" },
        logic: (event: any) => ({ createdAt: event.payloadFields.createdAt }),
    };

    return [
        users,
        credentials,
        sessions,
        roles,
        invites,
        userHistory,
    ] as unknown as AuthProjections<F>;
}
