import { randomUUID } from "node:crypto";
import { OWNER_ROLE } from "@/schema/scopes";
import { AuthError } from "@/shared/errors";
import type { LoginResult, RoleInfo, RolesInfo, User } from "@/shared/types";
import {
    AUTH_LOCK,
    findUserByEmail,
    getCredentials,
    getRuntimeRoles,
    getUser,
    resolveScopes,
    roleExists,
    scopesOfRole,
    scopesOfRoles,
    userOf,
    type Client,
    type Context,
    type InviteRow,
    type Reader,
    type RoleRow,
    type Tx,
} from "./context";
import { hashPassword } from "./crypto";
import { insertUser } from "./flows";
import {
    asId,
    asName,
    asNewPassword,
    asRoles,
    asScopes,
    asString,
    asUserFields,
    normalizeEmail,
} from "./input";
import { invalidateInvites } from "./invites";
import {
    finishSession,
    logOutEverywhere,
    outcome,
    requireFullSession,
    requireSession,
    revokeSessions,
    startSession,
    type Outcome,
} from "./sessions";
import { createToken, readTenantToken } from "./tokens";

/** who changes something: a user, whose scopes limit it, or trusted code of the app */
export type Actor = { userId: string } | "system";

/**
 * The scopes of the actor as they are now, null for trusted code. Read in the command which
 * changes something, as roles might have changed since the token was issued.
 *
 * @throws AuthError if the actor is no user anymore, or has not the required scope
 */
async function scopesOfActor(context: Context, reader: Reader, actor: Actor, required: string) {
    if (actor === "system") {
        return null;
    }

    const user = await getUser(reader, actor.userId);
    if (!user || user.disabled) {
        throw new AuthError("unauthenticated");
    }

    const scopes = await resolveScopes(context, reader, user.roles);
    if (!scopes.includes(required)) {
        throw new AuthError("forbidden");
    }

    return scopes;
}

/** nobody hands out, takes away or touches what they don't have themselves */
function assertHas(actorScopes: string[] | null, scopes: readonly string[]) {
    if (actorScopes && !scopes.every(scope => actorScopes.includes(scope))) {
        throw new AuthError("forbidden");
    }
}

/** to be called in a command which holds AUTH_LOCK, which all changes of owners do */
async function assertNotLastOwner(tx: Tx, user: User) {
    if (user.disabled || !user.roles.includes(OWNER_ROLE)) {
        return;
    }

    const owners = await tx.getAll("authUsers", {
        filter: { roles: { contains: [OWNER_ROLE] }, disabled: { eq: false } },
    });

    if (owners.length <= 1) {
        throw new AuthError("last_owner");
    }
}

/** locks the user. @throws AuthError `user_not_found` */
async function lockUser(tx: Tx, userId: string) {
    const credentials = await getCredentials(tx, userId);
    const user = credentials ? await getUser(tx, userId) : null;

    if (!credentials || !user) {
        throw new AuthError("user_not_found");
    }

    return { credentials, user };
}

export async function setRoles(
    context: Context,
    tenantId: string,
    actor: Actor,
    userId: string,
    requested: string[]
) {
    return await context.command(tenantId, async tx => {
        await tx.lock(AUTH_LOCK);
        const actorScopes = await scopesOfActor(context, tx, actor, "auth:users:update");
        const { user } = await lockUser(tx, userId);
        const runtimeRoles = await getRuntimeRoles(tx);
        const exists = (role: string) => roleExists(context.config, runtimeRoles, role);

        // a role which was deleted since it was assigned is dropped, a new one has to exist
        if (requested.some(role => !exists(role) && !user.roles.includes(role))) {
            throw new AuthError("role_not_found");
        }
        const roles = requested.filter(exists);

        assertHas(actorScopes, scopesOfRoles(context.config, runtimeRoles, user.roles));
        assertHas(actorScopes, scopesOfRoles(context.config, runtimeRoles, roles));

        if (!roles.includes(OWNER_ROLE)) {
            await assertNotLastOwner(tx, user);
        }

        await tx.publishEvent({
            name: "AuthUserRolesChanged",
            payloadFields: { userId, roles },
        });

        return (await getUser(tx, userId))!;
    });
}

export async function updateUser(
    context: Context,
    tenantId: string,
    actor: Actor,
    userId: string,
    input: { name?: unknown; fields?: unknown }
) {
    const fields = asUserFields(context.config, input.fields, "admin");
    const name = input.name === undefined ? undefined : asName(input.name);

    return await context.command(tenantId, async tx => {
        await tx.lock(AUTH_LOCK);
        const actorScopes = await scopesOfActor(context, tx, actor, "auth:users:update");
        const { user } = await lockUser(tx, userId);
        assertHas(actorScopes, await resolveScopes(context, tx, user.roles));

        await tx.publishEvent({
            name: "AuthUserUpdated",
            payloadFields: { userId, name, fields },
        });

        return (await getUser(tx, userId))!;
    });
}

export async function setDisabled(
    context: Context,
    tenantId: string,
    actor: Actor,
    userId: string,
    disabled: boolean
) {
    await context.command(tenantId, async tx => {
        await tx.lock(AUTH_LOCK);
        const actorScopes = await scopesOfActor(context, tx, actor, "auth:users:update");
        const { user } = await lockUser(tx, userId);
        assertHas(actorScopes, await resolveScopes(context, tx, user.roles));

        if (user.disabled === disabled) {
            return;
        }

        if (disabled) {
            await assertNotLastOwner(tx, user);
            await revokeSessions(tx, userId);
        }

        await tx.publishEvent({
            name: disabled ? "AuthUserDisabled" : "AuthUserEnabled",
            payloadFields: { userId },
        });
    });
}

export async function deleteUser(context: Context, tenantId: string, actor: Actor, userId: string) {
    const invites = await context.command(tenantId, async tx => {
        await tx.lock(AUTH_LOCK);
        const actorScopes = await scopesOfActor(context, tx, actor, "auth:users:delete");
        const credentials = await getCredentials(tx, userId);
        const user = credentials ? await getUser(tx, userId) : null;

        // deleted already. The invalidation below is done again, it might have failed
        if (!user) {
            return [];
        }

        assertHas(actorScopes, await resolveScopes(context, tx, user.roles));
        await assertNotLastOwner(tx, user);
        await revokeSessions(tx, userId);
        await tx.publishEvent({ name: "AuthUserDeleted", payloadFields: { userId } });

        const open = (await tx.getAll("authInvites", {
            filter: { email: { eq: user.email } },
        })) as InviteRow[];

        for (const invite of open) {
            await tx.publishEvent({
                name: "AuthInviteClosed",
                payloadFields: { inviteId: invite.id },
            });
        }

        return open.map(invite => invite.id);
    });

    for (const inviteId of invites) {
        await context.invalidate(tenantId, "authInvites", inviteId);
    }

    // all personal data of a user belongs to this row
    await context.invalidate(tenantId, "authCredentials", userId);
}

export async function createUser(
    context: Context,
    tenantId: string,
    input: {
        email: unknown;
        password?: unknown;
        name?: unknown;
        roles?: unknown;
        emailVerified?: boolean | undefined;
        fields?: unknown;
    }
) {
    const email = normalizeEmail(input.email);
    const name = asName(input.name);
    const fields = asUserFields(context.config, input.fields, "admin");
    const roles = input.roles === undefined ? context.config.defaultRoles : asRoles(input.roles);
    const passwordHash =
        input.password === undefined
            ? null
            : await hashPassword(
                  context.config.secret,
                  asNewPassword(context.config, input.password)
              );

    const result = await context.command(tenantId, async tx => {
        await tx.lock(AUTH_LOCK);
        const runtimeRoles = await getRuntimeRoles(tx);

        if (roles.some(role => !roleExists(context.config, runtimeRoles, role))) {
            throw new AuthError("role_not_found");
        }
        if (await findUserByEmail(tx, email)) {
            throw new AuthError("email_taken");
        }

        return await insertUser(tx, {
            email,
            name,
            passwordHash,
            roles,
            emailVerified: input.emailVerified ?? false,
            identity: null,
            fields,
        });
    });

    await invalidateInvites(context, tenantId, result.closedInvites);
    return result.user;
}

export async function setPassword(
    context: Context,
    tenantId: string,
    userId: string,
    password: unknown
) {
    const passwordHash = await hashPassword(
        context.config.secret,
        asNewPassword(context.config, password)
    );

    await context.command(tenantId, async tx => {
        await lockUser(tx, userId);
        await tx.publishEvent({
            name: "AuthPasswordChanged",
            payloadFields: { userId, passwordHash },
        });
        await revokeSessions(tx, userId);
    });
}

export async function removeTwoFactor(context: Context, tenantId: string, userId: string) {
    await context.command(tenantId, async tx => {
        const { credentials } = await lockUser(tx, userId);
        if (!credentials.totpSecret && !credentials.totpPendingSecret) {
            return;
        }

        await tx.publishEvent({ name: "AuthTwoFactorDisabled", payloadFields: { userId } });
    });
}

export async function revokeUserSessions(context: Context, tenantId: string, userId: string) {
    await context.command(tenantId, async tx => {
        await lockUser(tx, userId);
        await logOutEverywhere(tx, userId);
    });
}

// invitations

/** publishes an invitation in place of the ones the address has already */
async function insertInvite(
    context: Context,
    tx: Tx,
    email: string,
    roles: string[],
    invitedBy: string | null,
    actorScopes: string[] | null
) {
    const runtimeRoles = await getRuntimeRoles(tx);
    if (roles.some(role => !roleExists(context.config, runtimeRoles, role))) {
        throw new AuthError("role_not_found");
    }
    assertHas(actorScopes, scopesOfRoles(context.config, runtimeRoles, roles));

    if (await findUserByEmail(tx, email)) {
        throw new AuthError("email_taken");
    }

    const open = (await tx.getAll("authInvites", {
        filter: { email: { eq: email } },
    })) as InviteRow[];

    for (const invite of open) {
        assertHas(actorScopes, scopesOfRoles(context.config, runtimeRoles, invite.roles));
        await tx.publishEvent({
            name: "AuthInviteClosed",
            payloadFields: { inviteId: invite.id },
        });
    }

    const inviteId = randomUUID();
    const now = Date.now();

    await tx.publishEvent({
        name: "AuthInviteCreated",
        payloadFields: {
            inviteId,
            email,
            roles,
            invitedBy,
            createdAt: new Date(now).toISOString(),
            expiresAt: new Date(now + context.config.ttl.invite * 1000).toISOString(),
        },
    });

    return { inviteId, replaced: open.map(invite => invite.id) };
}

/** to be called after the command which created the invitation */
async function sendInvite(
    context: Context,
    tenantId: string,
    created: { inviteId: string; replaced: string[] },
    email: string,
    roles: string[],
    invitedBy: User | null
) {
    for (const id of created.replaced) {
        await context.invalidate(tenantId, "authInvites", id).catch(() => undefined);
    }

    const { token, expiresAt } = await createToken(
        context.config,
        "invite",
        tenantId,
        { inviteId: created.inviteId },
        context.config.ttl.invite
    );

    try {
        await context.config.sendEmail({
            type: "invite",
            tenantId,
            to: email,
            token,
            expiresAt,
            roles,
            invitedBy: invitedBy
                ? { id: invitedBy.id, email: invitedBy.email, name: invitedBy.name }
                : null,
            url: context.config.pageUrl(tenantId, "invite", { token }).href,
        });
    } catch (error) {
        context.config.onError(error);
        throw new AuthError("email_failed");
    }

    return { inviteId: created.inviteId };
}

export async function createInvite(
    context: Context,
    tenantId: string,
    actor: Actor,
    input: { email: unknown; roles: unknown }
) {
    const email = normalizeEmail(input.email);
    const roles = asRoles(input.roles);

    const created = await context.command(tenantId, async tx => {
        await tx.lock(AUTH_LOCK);
        const actorScopes = await scopesOfActor(context, tx, actor, "auth:users:invite");
        const invitedBy = actor === "system" ? null : actor.userId;

        return {
            ...(await insertInvite(context, tx, email, roles, invitedBy, actorScopes)),
            inviter: invitedBy ? await getUser(tx, invitedBy) : null,
        };
    });

    return await sendInvite(context, tenantId, created, email, roles, created.inviter);
}

export async function revokeInvite(
    context: Context,
    tenantId: string,
    actor: Actor,
    inviteId: string
) {
    await context.command(tenantId, async tx => {
        await tx.lock(AUTH_LOCK);
        const actorScopes = await scopesOfActor(context, tx, actor, "auth:users:invite");
        const invite = (await tx.getById("authInvites", inviteId)) as InviteRow | null;
        if (!invite) {
            throw new AuthError("invite_not_found");
        }

        assertHas(actorScopes, await resolveScopes(context, tx, invite.roles));
        await tx.publishEvent({ name: "AuthInviteClosed", payloadFields: { inviteId } });
    });

    // the invitation is gone, a failing removal of the address is reported by the context
    await context.invalidate(tenantId, "authInvites", inviteId).catch(() => undefined);
}

/**
 * The invitation of a token, if it can be accepted: it exists, has not expired, and whoever sent
 * it could still send it.
 *
 * @throws AuthError `invalid_token` otherwise
 */
export async function usableInvite(
    context: Context,
    reader: Reader,
    inviteId: string
): Promise<InviteRow> {
    const invite = (await reader.getById("authInvites", inviteId)) as InviteRow | null;
    if (!invite || Date.parse(invite.expiresAt) <= Date.now()) {
        throw new AuthError("invalid_token");
    }

    const runtimeRoles = await getRuntimeRoles(reader);
    const roles = invite.roles.filter(role => roleExists(context.config, runtimeRoles, role));

    if (invite.invitedBy) {
        const inviter = await getUser(reader, invite.invitedBy);
        const scopes =
            inviter && !inviter.disabled
                ? scopesOfRoles(context.config, runtimeRoles, inviter.roles)
                : [];
        const needed = roles.flatMap(role => scopesOfRole(context.config, runtimeRoles, role));

        if (!["auth:users:invite", ...needed].every(scope => scopes.includes(scope))) {
            throw new AuthError("invalid_token");
        }
    }

    return { ...invite, roles };
}

export async function lookupInvite(
    context: Context,
    client: Client,
    input: Record<string, unknown>
) {
    await context.limitIp(client.tenantId, "tokenPerIp", client.ip);
    const { inviteId } = await readTenantToken(
        context.config,
        "invite",
        client.tenantId,
        asString(input.token, "token")
    );
    const { email, roles, expiresAt } = await usableInvite(
        context,
        context.reader(client.tenantId),
        inviteId
    );

    return outcome({ email, roles, expiresAt });
}

export async function acceptInvite(
    context: Context,
    client: Client,
    input: Record<string, unknown>
): Promise<Outcome<LoginResult>> {
    const { config } = context;
    const { tenantId } = client;
    const password = asNewPassword(config, input.password);
    const name = asName(input.name);
    const fields = asUserFields(config, input.fields, "user");
    await context.limitIp(tenantId, "tokenPerIp", client.ip);
    const { inviteId } = await readTenantToken(
        config,
        "invite",
        tenantId,
        asString(input.token, "token")
    );
    const passwordHash = await hashPassword(config.secret, password);

    const result = await context.command(tenantId, async tx => {
        await tx.lock(AUTH_LOCK);
        const invite = await usableInvite(context, tx, inviteId);

        if (await findUserByEmail(tx, invite.email)) {
            throw new AuthError("email_taken");
        }

        const { user, closedInvites } = await insertUser(tx, {
            email: invite.email,
            name,
            passwordHash,
            roles: invite.roles,
            // the link was sent to the address
            emailVerified: true,
            identity: null,
            fields,
        });

        return { closedInvites, started: await startSession(context, tx, client, user) };
    });

    await invalidateInvites(context, tenantId, result.closedInvites);
    return await finishSession(context, client, result.started);
}

// runtime roles

const roleInfo = (context: Context, role: RoleRow): RoleInfo => ({
    id: role.id,
    name: role.name,
    scopes: scopesOfRole(context.config, [role], role.id),
    builtIn: false,
});

function asRoleName(value: unknown) {
    const name = asString(value, "name", 100).trim();
    if (!name) {
        throw new AuthError("invalid_request", "'name' has to contain characters");
    }

    return name;
}

function assertNameFree(context: Context, runtimeRoles: RoleRow[], name: string, id?: string) {
    const lower = name.toLowerCase();
    const taken =
        Object.keys(context.config.definition.roles).some(role => role.toLowerCase() === lower) ||
        runtimeRoles.some(role => role.id !== id && role.name.toLowerCase() === lower);

    if (taken) {
        throw new AuthError("role_name_taken");
    }
}

function assertAssignable(context: Context, scopes: string[]) {
    const scope = scopes.find(s => !context.config.definition.assignableScopes.includes(s));
    if (scope !== undefined) {
        throw new AuthError("scope_not_assignable", `the scope '${scope}' cannot be assigned`);
    }
}

export async function listRoles(context: Context, client: Client) {
    const session = await requireSession(context, client);
    const allowed = [
        "auth:roles:read",
        "auth:roles:manage",
        "auth:users:invite",
        "auth:users:update",
    ];
    if (!allowed.some(scope => session.scopes.includes(scope))) {
        throw new AuthError("forbidden");
    }

    const runtimeRoles = await getRuntimeRoles(context.reader(client.tenantId));
    const { definition } = context.config;

    return outcome<RolesInfo>({
        roles: [
            ...Object.keys(definition.roles).map(role => ({
                id: role,
                name: role,
                scopes: scopesOfRole(context.config, [], role).sort(),
                builtIn: true,
            })),
            ...runtimeRoles
                .map(role => roleInfo(context, role))
                .sort((a, b) => a.name.localeCompare(b.name)),
        ],
        assignableScopes: [...definition.assignableScopes],
    });
}

export async function createRole(context: Context, client: Client, input: Record<string, unknown>) {
    const session = await requireFullSession(context, client);
    const name = asRoleName(input.name);
    const scopes = asScopes(input.scopes);

    const role = await context.command(client.tenantId, async tx => {
        await tx.lock(AUTH_LOCK);
        const actorScopes = await scopesOfActor(
            context,
            tx,
            { userId: session.user.id },
            "auth:roles:manage"
        );
        assertAssignable(context, scopes);
        assertHas(actorScopes, scopes);
        assertNameFree(context, await getRuntimeRoles(tx), name);

        const role = { id: randomUUID(), name, scopes };
        await tx.publishEvent({
            name: "AuthRoleSaved",
            payloadFields: { roleId: role.id, name, scopes },
        });

        return role;
    });

    return outcome({ role: roleInfo(context, role) });
}

function assertRuntimeRoleId(context: Context, value: unknown) {
    if (typeof value === "string" && Object.hasOwn(context.config.definition.roles, value)) {
        throw new AuthError("forbidden", "the roles of the code cannot be changed at runtime");
    }

    return asId(value, "id");
}

export async function updateRole(context: Context, client: Client, input: Record<string, unknown>) {
    const session = await requireFullSession(context, client);
    const id = assertRuntimeRoleId(context, input.id);
    const newName = input.name === undefined ? undefined : asRoleName(input.name);
    const newScopes = input.scopes === undefined ? undefined : asScopes(input.scopes);

    const role = await context.command(client.tenantId, async tx => {
        await tx.lock(AUTH_LOCK);
        const actorScopes = await scopesOfActor(
            context,
            tx,
            { userId: session.user.id },
            "auth:roles:manage"
        );
        const runtimeRoles = await getRuntimeRoles(tx);
        const current = runtimeRoles.find(r => r.id === id);
        if (!current) {
            throw new AuthError("role_not_found");
        }

        const currentScopes = scopesOfRole(context.config, runtimeRoles, id);
        assertHas(actorScopes, currentScopes);

        const name = newName ?? current.name;
        const scopes = newScopes ?? currentScopes;
        assertAssignable(context, scopes);
        assertHas(actorScopes, scopes);
        assertNameFree(context, runtimeRoles, name, id);

        await tx.publishEvent({
            name: "AuthRoleSaved",
            payloadFields: { roleId: id, name, scopes },
        });

        return { id, name, scopes };
    });

    return outcome({ role: roleInfo(context, role) });
}

export async function deleteRole(context: Context, client: Client, input: Record<string, unknown>) {
    const session = await requireFullSession(context, client);
    const id = assertRuntimeRoleId(context, input.id);

    await context.command(client.tenantId, async tx => {
        await tx.lock(AUTH_LOCK);
        const actorScopes = await scopesOfActor(
            context,
            tx,
            { userId: session.user.id },
            "auth:roles:manage"
        );
        const runtimeRoles = await getRuntimeRoles(tx);
        if (!runtimeRoles.some(r => r.id === id)) {
            throw new AuthError("role_not_found");
        }

        assertHas(actorScopes, scopesOfRole(context.config, runtimeRoles, id));
        await tx.publishEvent({ name: "AuthRoleDeleted", payloadFields: { roleId: id } });
    });

    return outcome({ status: "ok" as const });
}

/** the first owner of a tenant, by password or by invitation */
export async function createOwner(
    context: Context,
    tenantId: string,
    input: { email: unknown; password?: unknown; name?: unknown; fields?: unknown }
) {
    const email = normalizeEmail(input.email);
    const name = asName(input.name);
    const fields = asUserFields(context.config, input.fields, "admin");
    const passwordHash =
        input.password === undefined
            ? null
            : await hashPassword(
                  context.config.secret,
                  asNewPassword(context.config, input.password)
              );

    const result = await context.command(tenantId, async tx => {
        await tx.lock(AUTH_LOCK);
        const users = (await tx.getAll("authUsers")).map(userOf);
        if (users.length) {
            throw new AuthError("tenant_exists");
        }

        if (passwordHash) {
            return await insertUser(tx, {
                email,
                name,
                passwordHash,
                roles: [OWNER_ROLE],
                emailVerified: true,
                identity: null,
                fields,
            });
        }

        return { invite: await insertInvite(context, tx, email, [OWNER_ROLE], null, null) };
    });

    if ("user" in result) {
        await invalidateInvites(context, tenantId, result.closedInvites);
        return { userId: result.user.id };
    }

    return await sendInvite(context, tenantId, result.invite, email, [OWNER_ROLE], null);
}
