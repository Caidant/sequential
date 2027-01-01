import { defineEvent, type EventPermissions } from "@caidant/sequential";
import type { TypeOfUserField, UserFieldInfo, UserFieldsDefinition } from "./userFields";

// No event has publish scopes: only superusers can publish them, which is what this package does
// after its own checks. Everything which is personal is owned by the user, and mapped by
// `authCredentials`, so that invalidating this one row removes all of it.

/**
 * The custom fields in an event. All of them can be undefined, so that fields can be added to the
 * definition later without breaking the events which were published before.
 */
type CustomFieldsPayload<F extends UserFieldsDefinition> = {
    data: { -readonly [K in keyof F]: `${TypeOfUserField<F[K]>}|Undefined` };
    undefinable: true;
};

type AuthEvent<
    Name extends string,
    Fields extends Record<string, any>,
    Gdpr extends string = never,
> = {
    name: Name;
    payloadFields: Fields;
    permissions?: EventPermissions;
    gdpr?: Readonly<Record<Gdpr, { readonly owner: string; readonly fallback: unknown }>>;
};

type UserCreatedEvent<F extends UserFieldsDefinition> = AuthEvent<
    "AuthUserCreated",
    {
        userId: "ID";
        email: "String";
        name: "String|Null";
        passwordHash: "String|Null";
        roles: { elementType: "String" };
        emailVerified: "Boolean";
        createdAt: "String";
        identity: "String|Null";
        fields: CustomFieldsPayload<F>;
    },
    "email" | "name" | "passwordHash" | "identity" | "fields"
>;

type UserUpdatedEvent<F extends UserFieldsDefinition> = AuthEvent<
    "AuthUserUpdated",
    {
        userId: "ID";
        name: "String|Null|Undefined";
        fields: CustomFieldsPayload<F>;
    },
    "name" | "fields"
>;

const owned = <const Fallback>(fallback: Fallback) => ({ owner: "userId" as const, fallback });

const userRolesChanged = defineEvent({
    name: "AuthUserRolesChanged",
    payloadFields: { userId: "ID", roles: { elementType: "String" } },
});

const userDisabled = defineEvent({
    name: "AuthUserDisabled",
    payloadFields: { userId: "ID" },
});

const userEnabled = defineEvent({
    name: "AuthUserEnabled",
    payloadFields: { userId: "ID" },
});

const userDeleted = defineEvent({
    name: "AuthUserDeleted",
    payloadFields: { userId: "ID" },
});

const emailChanged = defineEvent({
    name: "AuthEmailChanged",
    payloadFields: { userId: "ID", email: "String" },
    gdpr: { email: owned("") },
});

const emailVerified = defineEvent({
    name: "AuthEmailVerified",
    payloadFields: { userId: "ID" },
});

const passwordChanged = defineEvent({
    name: "AuthPasswordChanged",
    payloadFields: { userId: "ID", passwordHash: "String" },
    gdpr: { passwordHash: owned("") },
});

const twoFactorSetupStarted = defineEvent({
    name: "AuthTwoFactorSetupStarted",
    payloadFields: { userId: "ID", secret: "String" },
    gdpr: { secret: owned("") },
});

const twoFactorEnabled = defineEvent({
    name: "AuthTwoFactorEnabled",
    payloadFields: { userId: "ID", recoveryCodes: { elementType: "String" } },
    gdpr: { recoveryCodes: owned([]) },
});

const twoFactorDisabled = defineEvent({
    name: "AuthTwoFactorDisabled",
    payloadFields: { userId: "ID" },
});

const recoveryCodesRegenerated = defineEvent({
    name: "AuthRecoveryCodesRegenerated",
    payloadFields: { userId: "ID", recoveryCodes: { elementType: "String" } },
    gdpr: { recoveryCodes: owned([]) },
});

const recoveryCodeUsed = defineEvent({
    name: "AuthRecoveryCodeUsed",
    payloadFields: { userId: "ID", code: "String" },
    gdpr: { code: owned("") },
});

const identityLinked = defineEvent({
    name: "AuthIdentityLinked",
    payloadFields: { userId: "ID", identity: "String" },
    gdpr: { identity: owned("") },
});

const identityUnlinked = defineEvent({
    name: "AuthIdentityUnlinked",
    payloadFields: { userId: "ID", identity: "String" },
    gdpr: { identity: owned("") },
});

const sessionCreated = defineEvent({
    name: "AuthSessionCreated",
    payloadFields: {
        sessionId: "ID",
        userId: "ID",
        tokenHash: "String",
        userAgent: "String|Null",
        createdAt: "String",
        expiresAt: "String",
    },
    gdpr: { userAgent: owned(null) },
});

const sessionRevoked = defineEvent({
    name: "AuthSessionRevoked",
    payloadFields: { sessionId: "ID" },
});

/** all sessions were ended, which also invalidates what was started with the credentials */
const loggedOutEverywhere = defineEvent({
    name: "AuthLoggedOutEverywhere",
    payloadFields: { userId: "ID" },
});

const roleSaved = defineEvent({
    name: "AuthRoleSaved",
    payloadFields: { roleId: "ID", name: "String", scopes: { elementType: "String" } },
});

const roleDeleted = defineEvent({
    name: "AuthRoleDeleted",
    payloadFields: { roleId: "ID" },
});

const inviteCreated = defineEvent({
    name: "AuthInviteCreated",
    payloadFields: {
        inviteId: "ID",
        email: "String",
        roles: { elementType: "String" },
        invitedBy: "ID|Null",
        createdAt: "String",
        expiresAt: "String",
    },
    gdpr: { email: { owner: "inviteId", fallback: "" } },
});

const inviteClosed = defineEvent({
    name: "AuthInviteClosed",
    payloadFields: { inviteId: "ID" },
});

export type AuthEvents<F extends UserFieldsDefinition> = [
    UserCreatedEvent<F>,
    UserUpdatedEvent<F>,
    typeof userRolesChanged,
    typeof userDisabled,
    typeof userEnabled,
    typeof userDeleted,
    typeof emailChanged,
    typeof emailVerified,
    typeof passwordChanged,
    typeof twoFactorSetupStarted,
    typeof twoFactorEnabled,
    typeof twoFactorDisabled,
    typeof recoveryCodesRegenerated,
    typeof recoveryCodeUsed,
    typeof identityLinked,
    typeof identityUnlinked,
    typeof sessionCreated,
    typeof sessionRevoked,
    typeof loggedOutEverywhere,
    typeof roleSaved,
    typeof roleDeleted,
    typeof inviteCreated,
    typeof inviteClosed,
];

export function newAuthEvents<F extends UserFieldsDefinition>(
    userFields: Record<string, UserFieldInfo>
): AuthEvents<F> {
    const fields = {
        data: Object.fromEntries(
            Object.entries(userFields).map(([name, field]) => [name, `${field.type}|Undefined`])
        ),
        undefinable: true,
    };

    const userCreated = {
        name: "AuthUserCreated",
        payloadFields: {
            userId: "ID",
            email: "String",
            name: "String|Null",
            passwordHash: "String|Null",
            roles: { elementType: "String" },
            emailVerified: "Boolean",
            createdAt: "String",
            identity: "String|Null",
            fields,
        },
        gdpr: {
            email: owned(""),
            name: owned(null),
            passwordHash: owned(null),
            identity: owned(null),
            fields: owned({}),
        },
    };

    const userUpdated = {
        name: "AuthUserUpdated",
        payloadFields: { userId: "ID", name: "String|Null|Undefined", fields },
        gdpr: { name: owned(null), fields: owned({}) },
    };

    return [
        userCreated,
        userUpdated,
        userRolesChanged,
        userDisabled,
        userEnabled,
        userDeleted,
        emailChanged,
        emailVerified,
        passwordChanged,
        twoFactorSetupStarted,
        twoFactorEnabled,
        twoFactorDisabled,
        recoveryCodesRegenerated,
        recoveryCodeUsed,
        identityLinked,
        identityUnlinked,
        sessionCreated,
        sessionRevoked,
        loggedOutEverywhere,
        roleSaved,
        roleDeleted,
        inviteCreated,
        inviteClosed,
    ] as unknown as AuthEvents<F>;
}
