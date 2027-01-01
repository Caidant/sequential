import { randomUUID } from "node:crypto";
import { AuthError } from "@/shared/errors";
import {
    AUTH_LOCK,
    findUserByEmail,
    getCredentials,
    getUser,
    type Client,
    type Context,
    type Tx,
} from "./context";
import { hashPassword, verifyPassword } from "./crypto";
import {
    asGivenPassword,
    asName,
    asNewPassword,
    asString,
    asUserFields,
    normalizeEmail,
} from "./input";
import { closeInvitesFor, invalidateInvites } from "./invites";
import {
    createSession,
    finishSession,
    loggedIn,
    logOutEverywhere,
    outcome,
    requireRefreshSession,
    requireSession,
    revokeSessions,
    startSession,
} from "./sessions";
import { createToken, readTenantToken } from "./tokens";
import { consumeCode, finishLogin, reauthenticate } from "./twoFactor";

const ok = () => outcome({ status: "ok" as const });

export interface NewUser {
    email: string;
    name: string | null;
    passwordHash: string | null;
    roles: string[];
    emailVerified: boolean;
    identity: string | null;
    fields: Record<string, unknown>;
}

/**
 * Publishes a new user, and closes the invitations of their address. The command has to hold
 * AUTH_LOCK and has to have checked that nobody has the email address. After it,
 * `invalidateInvites` removes the address from the closed invitations.
 */
export async function insertUser(tx: Tx, user: NewUser) {
    const userId = randomUUID();

    await tx.publishEvent({
        name: "AuthUserCreated",
        payloadFields: { userId, ...user, createdAt: new Date().toISOString() },
    });

    return {
        user: (await getUser(tx, userId))!,
        closedInvites: await closeInvitesFor(tx, user.email),
    };
}

/** so that the duration of a response does not tell which way it took */
async function takeAtLeast<Result>(ms: number, run: () => Promise<Result>) {
    const wait = new Promise(resolve => setTimeout(resolve, ms));

    try {
        return await run();
    } finally {
        await wait;
    }
}

export async function register(context: Context, client: Client, input: Record<string, unknown>) {
    const { config } = context;
    if (config.registration !== "open") {
        throw new AuthError("registration_closed");
    }

    const { tenantId } = client;
    const email = normalizeEmail(input.email);
    const name = asName(input.name);
    const fields = asUserFields(config, input.fields, "user");
    await context.limitIp(tenantId, "emailPerIp", client.ip);

    return await takeAtLeast(config.minResponseMs, async () => {
        if (!(await context.mayEmail(tenantId, "register", email))) {
            return ok();
        }

        const existing = await findUserByEmail(context.reader(tenantId), email);

        if (!existing) {
            // nothing is stored: the user is part of the link, and created when it is confirmed. The
            // password is only chosen then, by who has shown that the address is theirs
            const { token, expiresAt } = await createToken(
                config,
                "register",
                tenantId,
                { email, name, fields },
                config.ttl.registration
            );
            context.sendQuietly({
                type: "verifyEmail",
                tenantId,
                to: email,
                name,
                token,
                expiresAt,
                url: config.pageUrl(tenantId, "verifyEmail", { token }).href,
            });
        } else if (!existing.disabled) {
            context.sendQuietly({
                type: "accountExists",
                tenantId,
                to: email,
                url: config.pageUrl(tenantId, "signIn").href,
            });
        }

        return ok();
    });
}

export async function confirmRegistration(
    context: Context,
    client: Client,
    input: Record<string, unknown>
) {
    const { config } = context;
    if (config.registration !== "open") {
        throw new AuthError("registration_closed");
    }

    const password = asNewPassword(config, input.password);
    await context.limitIp(client.tenantId, "tokenPerIp", client.ip);
    const token = await readTenantToken(
        config,
        "register",
        client.tenantId,
        asString(input.token, "token")
    );
    const passwordHash = await hashPassword(config.secret, password);

    const result = await context.command(client.tenantId, async tx => {
        await tx.lock(AUTH_LOCK);

        if (await findUserByEmail(tx, token.email)) {
            throw new AuthError("invalid_token");
        }

        // a link stays used, also if its user is deleted before it expires
        const unused = await context.redis.setIfNew(
            `sequential-auth:used:${client.tenantId}:${token.jti}`,
            Math.max(token.exp - Math.floor(Date.now() / 1000), 1)
        );
        if (!unused) {
            throw new AuthError("invalid_token");
        }

        const { user, closedInvites } = await insertUser(tx, {
            email: token.email,
            name: token.name,
            passwordHash,
            roles: config.defaultRoles,
            emailVerified: true,
            identity: null,
            // a field might have been removed or changed since the link was sent
            fields: Object.fromEntries(
                Object.entries(token.fields).filter(([name]) =>
                    Object.hasOwn(config.definition.userFields, name)
                )
            ),
        });

        return { closedInvites, started: await startSession(context, tx, client, user) };
    });

    await invalidateInvites(context, client.tenantId, result.closedInvites);
    return await finishSession(context, client, result.started);
}

export async function login(context: Context, client: Client, input: Record<string, unknown>) {
    const { tenantId } = client;
    let email: string;
    try {
        email = normalizeEmail(input.email);
    } catch {
        throw new AuthError("invalid_credentials");
    }
    const password = asGivenPassword(input.password);

    // in this order: attempts which one IP has no right to anymore must not count against the
    // address, or a single client could lock the user out from everywhere
    await context.limitIp(tenantId, "loginPerIp", client.ip);
    // without an IP, the limit is per address
    await context.limit(tenantId, "login", email, client.ip ?? "");
    await context.limit(tenantId, "loginPerEmail", email);

    const reader = context.reader(tenantId);
    const user = await findUserByEmail(reader, email);
    const credentials = user ? await getCredentials(reader, user.id) : null;
    const valid = await verifyPassword(
        context.config.secret,
        password,
        credentials?.passwordHash ?? null
    );

    if (!valid || !user || !credentials || user.disabled) {
        throw new AuthError("invalid_credentials");
    }

    await context.resetLimit(tenantId, "login", email, client.ip ?? "");
    return await finishLogin(context, client, user.id, credentials.credentialVersion);
}

export async function forgotPassword(
    context: Context,
    client: Client,
    input: Record<string, unknown>
) {
    const { config } = context;
    const { tenantId } = client;
    const email = normalizeEmail(input.email);
    await context.limitIp(tenantId, "emailPerIp", client.ip);

    return await takeAtLeast(config.minResponseMs, async () => {
        if (!(await context.mayEmail(tenantId, "resetPassword", email))) {
            return ok();
        }

        const reader = context.reader(tenantId);
        const user = await findUserByEmail(reader, email);
        const credentials = user && !user.disabled ? await getCredentials(reader, user.id) : null;

        if (user && credentials) {
            // nothing is stored: the link is valid until the credentials of the user change
            const { token, expiresAt } = await createToken(
                config,
                "reset-password",
                tenantId,
                { userId: user.id, credentialVersion: credentials.credentialVersion },
                config.ttl.passwordReset
            );
            context.sendQuietly({
                type: "resetPassword",
                tenantId,
                to: email,
                name: user.name,
                token,
                expiresAt,
                url: config.pageUrl(tenantId, "resetPassword", { token }).href,
            });
        }

        return ok();
    });
}

export async function resetPassword(
    context: Context,
    client: Client,
    input: Record<string, unknown>
) {
    const { config } = context;
    const password = asNewPassword(config, input.password);
    await context.limitIp(client.tenantId, "tokenPerIp", client.ip);
    const token = await readTenantToken(
        config,
        "reset-password",
        client.tenantId,
        asString(input.token, "token")
    );
    const passwordHash = await hashPassword(config.secret, password);
    const { userId } = token;

    await context.command(client.tenantId, async tx => {
        const credentials = await getCredentials(tx, userId);
        const user = credentials ? await getUser(tx, userId) : null;

        if (
            !credentials ||
            !user ||
            user.disabled ||
            credentials.credentialVersion !== token.credentialVersion
        ) {
            throw new AuthError("invalid_token");
        }

        await tx.publishEvent({
            name: "AuthPasswordChanged",
            payloadFields: { userId, passwordHash },
        });
        if (!user.emailVerified) {
            await tx.publishEvent({ name: "AuthEmailVerified", payloadFields: { userId } });
        }
        // whoever had access to the account might have linked an account of their own
        for (const identity of credentials.identities) {
            await tx.publishEvent({
                name: "AuthIdentityUnlinked",
                payloadFields: { userId, identity },
            });
        }
        await logOutEverywhere(tx, userId);
    });

    // no session: the user logs in with the new password, and with their second factor
    return ok();
}

export async function changePassword(
    context: Context,
    client: Client,
    input: Record<string, unknown>
) {
    const { config } = context;
    // it answers with a new refresh token, so it takes the current one
    const session = await requireRefreshSession(context, client);
    const userId = session.user.id;
    const currentPassword = asGivenPassword(input.currentPassword);
    const password = asNewPassword(config, input.password);
    const code = input.code === undefined ? null : asString(input.code, "code", 100);
    await context.limit(client.tenantId, "verifyPerUser", userId);

    const before = await getCredentials(context.reader(client.tenantId), userId);
    if (!before?.passwordHash) {
        throw new AuthError("password_not_set");
    }
    if (!(await verifyPassword(config.secret, currentPassword, before.passwordHash))) {
        throw new AuthError("invalid_credentials");
    }

    const passwordHash = await hashPassword(config.secret, password);

    const result = await context.command(client.tenantId, async tx => {
        const credentials = await getCredentials(tx, userId);
        const user = credentials ? await getUser(tx, userId) : null;
        if (credentials?.credentialVersion !== before.credentialVersion) {
            throw new AuthError("invalid_credentials");
        }
        if (!user || user.disabled || !(await tx.getById("authSessions", session.row.id))) {
            throw new AuthError("unauthenticated");
        }
        if (credentials.totpSecret) {
            if (code === null) {
                throw new AuthError("reauthentication_required");
            }
            if (!(await consumeCode(context, tx, client.tenantId, credentials, code))) {
                throw new AuthError("invalid_code");
            }
        }

        await tx.publishEvent({
            name: "AuthPasswordChanged",
            payloadFields: { userId, passwordHash },
        });
        // also the current one: a copy of its refresh token must not outlive the password
        await revokeSessions(tx, userId);

        return { user, session: await createSession(context, tx, client, userId) };
    });

    return await loggedIn(context, client, result.session, result.user);
}

export async function changeEmail(
    context: Context,
    client: Client,
    input: Record<string, unknown>
) {
    const { config } = context;
    const { tenantId } = client;
    const session = await requireSession(context, client);
    const email = normalizeEmail(input.email);
    await context.limitIp(tenantId, "emailPerIp", client.ip);
    const credentials = await reauthenticate(context, client, session, input);

    if (email === session.user.email || !(await context.mayEmail(tenantId, "changeEmail", email))) {
        return ok();
    }

    const reader = context.reader(tenantId);
    if (await findUserByEmail(reader, email)) {
        // the answer is the same, the owner of the address is told instead
        context.sendQuietly({
            type: "accountExists",
            tenantId,
            to: email,
            url: config.pageUrl(tenantId, "signIn").href,
        });
        return ok();
    }

    const { token, expiresAt } = await createToken(
        config,
        "change-email",
        tenantId,
        { userId: session.user.id, credentialVersion: credentials.credentialVersion, email },
        config.ttl.emailChange
    );
    context.sendQuietly({
        type: "changeEmail",
        tenantId,
        to: email,
        name: session.user.name,
        token,
        expiresAt,
        url: config.pageUrl(tenantId, "changeEmail", { token }).href,
    });

    return ok();
}

export async function confirmEmailChange(
    context: Context,
    client: Client,
    input: Record<string, unknown>
) {
    await context.limitIp(client.tenantId, "tokenPerIp", client.ip);
    const token = await readTenantToken(
        context.config,
        "change-email",
        client.tenantId,
        asString(input.token, "token")
    );

    // the link alone only proves that someone reads the new address, not that the user wants it:
    // anybody could ask for the address of someone else and wait for them to click
    // with the refresh token: the address is what a password reset goes to
    const session = await requireRefreshSession(context, client);
    if (session.user.id !== token.userId) {
        throw new AuthError("forbidden", "the link belongs to another user");
    }

    const result = await context.command(client.tenantId, async tx => {
        await tx.lock(AUTH_LOCK);
        const credentials = await getCredentials(tx, token.userId);
        const user = credentials ? await getUser(tx, token.userId) : null;

        if (
            !credentials ||
            !user ||
            user.disabled ||
            credentials.credentialVersion !== token.credentialVersion
        ) {
            throw new AuthError("invalid_token");
        }
        if (!(await tx.getById("authSessions", session.row.id))) {
            throw new AuthError("unauthenticated");
        }

        if (await findUserByEmail(tx, token.email)) {
            throw new AuthError("email_taken");
        }

        await tx.publishEvent({
            name: "AuthEmailChanged",
            payloadFields: { userId: token.userId, email: token.email },
        });

        return { previous: user, closedInvites: await closeInvitesFor(tx, token.email) };
    });

    await invalidateInvites(context, client.tenantId, result.closedInvites);
    context.sendQuietly({
        type: "emailChanged",
        tenantId: client.tenantId,
        to: result.previous.email,
        name: result.previous.name,
        newEmail: token.email,
        url: context.config.pageUrl(client.tenantId, "signIn").href,
    });

    return ok();
}

export async function updateProfile(
    context: Context,
    client: Client,
    input: Record<string, unknown>
) {
    const session = await requireSession(context, client);
    const userId = session.user.id;
    const fields = asUserFields(context.config, input.fields, "user");
    const name = input.name === undefined ? undefined : asName(input.name);

    const user = await context.command(client.tenantId, async tx => {
        if (!(await getCredentials(tx, userId))) {
            throw new AuthError("unauthenticated");
        }

        await tx.publishEvent({
            name: "AuthUserUpdated",
            payloadFields: { userId, name, fields },
        });

        return (await getUser(tx, userId))!;
    });

    return outcome({ user });
}
