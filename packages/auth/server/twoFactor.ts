import { randomBytes } from "node:crypto";
import { AuthError } from "@/shared/errors";
import type { Reauthentication, User } from "@/shared/types";
import {
    AUTH_LOCK,
    getCredentials,
    getUser,
    twoFactorRequired,
    type Client,
    type Context,
    type CredentialsRow,
    type Reader,
    type Tx,
} from "./context";
import { newCookie, parseCookies } from "./cookies";
import { decryptSecret, encryptSecret, keyedHash, verifyPassword } from "./crypto";
import { findIdentityOwner } from "./identities";
import { asGivenPassword, asString } from "./input";
import {
    CHALLENGE_COOKIE,
    createSession,
    findSession,
    finishSession,
    loggedIn,
    outcome,
    requireFullSession,
    requireRefreshSession,
    requireSession,
    revokeSessions,
    startSession,
    type ActiveSession,
} from "./sessions";
import { createToken, readTenantToken, type DecodedToken } from "./tokens";
import { base32Encode, matchTotp, newTotpSecret, otpauthUri } from "./totp";

const RECOVERY_CODE_COUNT = 10;

const secretContext = (tenantId: string, userId: string) => ["totp", tenantId, userId];

const recoveryCodeHash = (context: Context, tenantId: string, userId: string, code: string) =>
    keyedHash(
        context.config.secret,
        "recovery-code",
        tenantId,
        userId,
        code.toLowerCase().replace(/[\s-]/g, "")
    );

function newRecoveryCodes(context: Context, tenantId: string, userId: string) {
    const codes = Array.from({ length: RECOVERY_CODE_COUNT }, () => {
        // 10 characters, 50 bits
        const code = base32Encode(randomBytes(7)).slice(0, 10).toLowerCase();
        return `${code.slice(0, 5)}-${code.slice(5)}`;
    });

    return { codes, hashes: codes.map(code => recoveryCodeHash(context, tenantId, userId, code)) };
}

/** marks the code of this period as used. False if it was used before */
function claimTotpCounter(context: Context, tenantId: string, userId: string, counter: number) {
    return context.redis.setIfNew(`sequential-auth:totp:${tenantId}:${userId}:${counter}`, 120);
}

/**
 * Whether the code is one of the user's, from their authenticator app or one of the recovery codes.
 * A code which is right is used up by this.
 */
export async function consumeCode(
    context: Context,
    tx: Tx,
    tenantId: string,
    credentials: CredentialsRow,
    input: string
) {
    if (!credentials.totpSecret) {
        return false;
    }

    const userId = credentials.id;
    const code = input.replace(/\s/g, "");

    if (/^\d{6}$/.test(code)) {
        const secret = decryptSecret(
            context.config.secret,
            credentials.totpSecret,
            secretContext(tenantId, userId)
        );
        const counter = matchTotp(secret, code, Date.now());

        return counter !== null && (await claimTotpCounter(context, tenantId, userId, counter));
    }

    const hash = recoveryCodeHash(context, tenantId, userId, code);
    if (!credentials.recoveryCodes.includes(hash)) {
        return false;
    }

    await tx.publishEvent({
        name: "AuthRecoveryCodeUsed",
        payloadFields: { userId, code: hash },
    });
    return true;
}

/**
 * What follows the first factor of a login, a password or a provider: a session, or the challenge
 * for the second factor.
 */
export async function finishLogin(
    context: Context,
    client: Client,
    userId: string,
    credentialVersion: number
) {
    const credentials = await getCredentials(context.reader(client.tenantId), userId);

    if (credentials?.totpSecret) {
        return await challengeFor(context, client, userId, credentialVersion, null);
    }

    const result = await context.command(client.tenantId, async tx => {
        const current = await getCredentials(tx, userId);
        const user = current ? await getUser(tx, userId) : null;

        // the password or the second factor might have changed while it was checked
        if (
            !current ||
            !user ||
            user.disabled ||
            current.credentialVersion !== credentialVersion ||
            current.totpSecret
        ) {
            throw new AuthError("invalid_credentials");
        }

        return await startSession(context, tx, client, user);
    });

    return await finishSession(context, client, result);
}

export async function challengeFor(
    context: Context,
    client: Client,
    userId: string,
    credentialVersion: number,
    link: string | null
) {
    const { token } = await createToken(
        context.config,
        "two-factor",
        client.tenantId,
        { userId, credentialVersion, link },
        context.config.ttl.twoFactor
    );

    return outcome({ status: "two_factor_required" as const, challenge: token });
}

export async function verifyTwoFactor(
    context: Context,
    client: Client,
    input: Record<string, unknown>
) {
    const code = asString(input.code, "code", 100);
    const token =
        input.challenge === undefined
            ? parseCookies(client.cookieHeader).get(CHALLENGE_COOKIE)
            : input.challenge;
    if (typeof token !== "string") {
        throw new AuthError("invalid_token");
    }

    const challenge = await readTenantToken(context.config, "two-factor", client.tenantId, token);
    const { userId, link } = challenge;
    await context.limit(client.tenantId, "verifyPerUser", userId);

    const result = await context.command(client.tenantId, async tx => {
        if (link) {
            await tx.lock(AUTH_LOCK);
        }

        const credentials = await getCredentials(tx, userId);
        const user = credentials ? await getUser(tx, userId) : null;

        if (
            !credentials ||
            !user ||
            user.disabled ||
            !credentials.totpSecret ||
            credentials.credentialVersion !== challenge.credentialVersion
        ) {
            throw new AuthError("invalid_token");
        }

        if (!(await consumeCode(context, tx, client.tenantId, credentials, code))) {
            throw new AuthError("invalid_code");
        }

        if (link) {
            const owner = await findIdentityOwner(tx, link);

            if (owner && owner.id !== userId) {
                throw new AuthError("identity_in_use");
            }
            if (!owner) {
                await tx.publishEvent({
                    name: "AuthIdentityLinked",
                    payloadFields: { userId, identity: link },
                });
            }
        }

        return { user, session: await createSession(context, tx, client, userId) };
    });

    await context.resetLimit(client.tenantId, "verifyPerUser", userId);
    return await loggedIn(context, client, result.session, result.user);
}

/**
 * Makes sure that it is the user themselves who does something sensitive, and not only someone
 * with their session. Users with a second factor enter a code, their password is not enough.
 * Others enter their password, or if they have none, have logged in recently.
 *
 * Always needs the refresh token of the session, an access token alone is not enough.
 *
 * @returns the credentials as they were before the check. Whatever the check allows is void if
 * their `credentialVersion` changes
 */
export async function reauthenticate(
    context: Context,
    client: Client,
    session: ActiveSession,
    input: Reauthentication | Record<string, unknown>
) {
    const { tenantId } = client;
    const userId = session.user.id;
    await requireFullSession(context, client);

    const credentials = await getCredentials(context.reader(tenantId), userId);
    if (!credentials) {
        throw new AuthError("unauthenticated");
    }

    if (input.password !== undefined && !credentials.totpSecret) {
        const password = asGivenPassword(input.password);
        await context.limit(tenantId, "verifyPerUser", userId);

        if (!(await verifyPassword(context.config.secret, password, credentials.passwordHash))) {
            throw new AuthError("invalid_credentials");
        }

        return credentials;
    }

    if (input.code !== undefined) {
        const code = asString(input.code, "code", 100);
        await context.limit(tenantId, "verifyPerUser", userId);

        const valid = await context.command(tenantId, async tx => {
            const current = await getCredentials(tx, userId);
            return !!current && (await consumeCode(context, tx, tenantId, current, code));
        });

        if (!valid) {
            throw new AuthError("invalid_code");
        }

        return credentials;
    }

    const recent =
        Date.parse(session.row.createdAt) > Date.now() - context.config.ttl.recentLogin * 1000;

    if (credentials.passwordHash || credentials.totpSecret || !recent) {
        throw new AuthError("reauthentication_required");
    }

    return credentials;
}

type SetupChallenge = DecodedToken<"two-factor-setup">;

/**
 * The challenge of a login which waits for the user to set up their second factor, null for a
 * request of a logged in user. After a login with a provider it is in a cookie.
 */
async function readSetupChallenge(
    context: Context,
    client: Client,
    input: Record<string, unknown>
): Promise<SetupChallenge | null> {
    const read = (token: string) =>
        readTenantToken(context.config, "two-factor-setup", client.tenantId, token);

    if (input.challenge !== undefined) {
        if (typeof input.challenge !== "string") {
            throw new AuthError("invalid_token");
        }
        return await read(input.challenge);
    }

    const cookie = parseCookies(client.cookieHeader).get(CHALLENGE_COOKIE);
    if (!cookie || (await findSession(context, client))) {
        return null;
    }

    // it may also be expired, or the challenge for a code
    return await read(cookie).catch(() => null);
}

/** the credentials of the user of a challenge, locked. Only as long as they have no second factor */
async function lockEnrollment(tx: Tx, challenge: SetupChallenge) {
    const credentials = await getCredentials(tx, challenge.userId);
    const user = credentials ? await getUser(tx, challenge.userId) : null;

    if (
        !credentials ||
        !user ||
        user.disabled ||
        credentials.totpSecret ||
        credentials.credentialVersion !== challenge.credentialVersion
    ) {
        throw new AuthError("invalid_token");
    }

    return { credentials, user };
}

export async function setupTwoFactor(
    context: Context,
    client: Client,
    input: Record<string, unknown>
) {
    const { tenantId } = client;
    const challenge = await readSetupChallenge(context, client, input);
    let userId: string;

    if (challenge) {
        userId = challenge.userId;
        await context.limit(tenantId, "verifyPerUser", userId);
    } else {
        const session = await requireSession(context, client);
        if (session.user.twoFactorEnabled) {
            throw new AuthError("two_factor_already_enabled");
        }
        await reauthenticate(context, client, session, input);
        userId = session.user.id;
    }

    const secret = newTotpSecret();

    const email = await context.command(tenantId, async tx => {
        let user;
        if (challenge) {
            ({ user } = await lockEnrollment(tx, challenge));
        } else {
            const credentials = await getCredentials(tx, userId);
            user = credentials ? await getUser(tx, userId) : null;
            if (!credentials || !user) {
                throw new AuthError("unauthenticated");
            }
            if (credentials.totpSecret) {
                throw new AuthError("two_factor_already_enabled");
            }
        }

        await tx.publishEvent({
            name: "AuthTwoFactorSetupStarted",
            payloadFields: {
                userId,
                secret: encryptSecret(
                    context.config.secret,
                    secret,
                    secretContext(tenantId, userId)
                ),
            },
        });

        return user.email;
    });

    return outcome({
        secret,
        uri: otpauthUri(secret, context.config.totpIssuer(tenantId), email),
    });
}

export async function enableTwoFactor(
    context: Context,
    client: Client,
    input: Record<string, unknown>
) {
    const { tenantId } = client;
    const challenge = await readSetupChallenge(context, client, input);
    // it answers with a new refresh token, so without a challenge it takes the current one
    const session = challenge ? null : await requireRefreshSession(context, client);
    const userId = challenge ? challenge.userId : session!.user.id;
    const code = asString(input.code, "code", 100).replace(/\s/g, "");

    await context.limit(tenantId, "verifyPerUser", userId);
    const { codes, hashes } = newRecoveryCodes(context, tenantId, userId);

    const result = await context.command(tenantId, async tx => {
        const link = challenge?.link;
        if (link) {
            await tx.lock(AUTH_LOCK);
        }

        let credentials: CredentialsRow;
        if (challenge) {
            ({ credentials } = await lockEnrollment(tx, challenge));
        } else {
            const current = await getCredentials(tx, userId);
            const user = current ? await getUser(tx, userId) : null;
            if (!current || !user || user.disabled) {
                throw new AuthError("unauthenticated");
            }
            if (!(await tx.getById("authSessions", session!.row.id))) {
                throw new AuthError("unauthenticated");
            }
            if (current.totpSecret) {
                throw new AuthError("two_factor_already_enabled");
            }
            credentials = current;
        }
        if (!credentials.totpPendingSecret) {
            throw new AuthError("two_factor_not_set_up");
        }

        const secret = decryptSecret(
            context.config.secret,
            credentials.totpPendingSecret,
            secretContext(tenantId, userId)
        );
        const counter = matchTotp(secret, code, Date.now());

        if (counter === null || !(await claimTotpCounter(context, tenantId, userId, counter))) {
            throw new AuthError("invalid_code");
        }

        if (link) {
            const owner = await findIdentityOwner(tx, link);

            if (owner && owner.id !== userId) {
                throw new AuthError("identity_in_use");
            }
            if (!owner) {
                await tx.publishEvent({
                    name: "AuthIdentityLinked",
                    payloadFields: { userId, identity: link },
                });
            }
        }

        await tx.publishEvent({
            name: "AuthTwoFactorEnabled",
            payloadFields: { userId, recoveryCodes: hashes },
        });
        // sessions from before have never seen a second factor. Also the current one is replaced,
        // as someone else might have a copy of its refresh token
        await revokeSessions(tx, userId);

        return {
            user: (await getUser(tx, userId))!,
            session: await createSession(context, tx, client, userId),
        };
    });

    if (challenge) {
        await context.resetLimit(tenantId, "verifyPerUser", userId);
    }

    const { data, cookies } = await loggedIn(context, client, result.session, result.user);
    return outcome({ recoveryCodes: codes, session: data.session }, cookies);
}

async function assertNotRequired(context: Context, reader: Reader, tenantId: string, user: User) {
    if (await twoFactorRequired(context, reader, tenantId, user)) {
        throw new AuthError("two_factor_enforced");
    }
}

async function assertEnabled(context: Context, client: Client, userId: string) {
    const credentials = await getCredentials(context.reader(client.tenantId), userId);
    if (!credentials?.totpSecret) {
        throw new AuthError("two_factor_not_enabled");
    }
}

export async function disableTwoFactor(
    context: Context,
    client: Client,
    input: Record<string, unknown>
) {
    const session = await requireSession(context, client);
    const userId = session.user.id;

    await assertEnabled(context, client, userId);
    // before the code is asked for, and again once the user is locked, as their roles might change
    await assertNotRequired(
        context,
        context.reader(client.tenantId),
        client.tenantId,
        session.user
    );
    await reauthenticate(context, client, session, input);

    await context.command(client.tenantId, async tx => {
        const credentials = await getCredentials(tx, userId);
        const user = credentials ? await getUser(tx, userId) : null;
        if (!credentials?.totpSecret || !user) {
            throw new AuthError("two_factor_not_enabled");
        }
        await assertNotRequired(context, tx, client.tenantId, user);

        await tx.publishEvent({ name: "AuthTwoFactorDisabled", payloadFields: { userId } });
    });

    return outcome({ status: "ok" as const }, [
        newCookie(context.config, client.tenantId, CHALLENGE_COOKIE, "", 0),
    ]);
}

export async function regenerateRecoveryCodes(
    context: Context,
    client: Client,
    input: Record<string, unknown>
) {
    const session = await requireSession(context, client);
    const userId = session.user.id;

    await assertEnabled(context, client, userId);
    await reauthenticate(context, client, session, input);

    const { codes, hashes } = newRecoveryCodes(context, client.tenantId, userId);

    await context.command(client.tenantId, async tx => {
        const credentials = await getCredentials(tx, userId);
        if (!credentials?.totpSecret) {
            throw new AuthError("two_factor_not_enabled");
        }

        await tx.publishEvent({
            name: "AuthRecoveryCodesRegenerated",
            payloadFields: { userId, recoveryCodes: hashes },
        });
    });

    return outcome({ recoveryCodes: codes });
}
