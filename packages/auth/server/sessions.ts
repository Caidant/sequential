import { randomUUID } from "node:crypto";
import { AuthError } from "@/shared/errors";
import type { ClientSession, LoginResult, User } from "@/shared/types";
import {
    getCredentials,
    getUser,
    mustEnroll,
    resolveScopes,
    type Client,
    type Context,
    type Reader,
    type SessionRow,
    type Tx,
} from "./context";
import { newCookie, parseCookies, type AuthCookie } from "./cookies";
import { keyedHash, randomToken, safeEqual } from "./crypto";
import { createAccessToken, createToken, readAccessToken } from "./tokens";

/** a result of the API, with the cookies which belong into the response */
export interface Outcome<Data> {
    data: Data;
    cookies: AuthCookie[];
}

export const outcome = <Data>(data: Data, cookies: AuthCookie[] = []): Outcome<Data> => ({
    data,
    cookies,
});

export const CHALLENGE_COOKIE = "sequential-auth-challenge";
export const SSO_COOKIE = "sequential-auth-sso";

/** more sessions of one user end the oldest */
export const MAX_SESSIONS_PER_USER = 50;

const tokenHash = (context: Context, tenantId: string, sessionId: string, random: string) =>
    keyedHash(context.config.secret, "session-token", tenantId, sessionId, random);

export interface NewSession {
    id: string;
    refreshToken: string;
    expiresAt: Date;
}

/**
 * Creates a session of a user. The command has to hold the lock of the user's credentials, and
 * has to have checked that the user may log in. After a first factor, use `startSession`.
 *
 * @throws AuthError `unauthenticated` if the user has to set up a second factor first
 */
export async function createSession(
    context: Context,
    tx: Tx,
    client: Client,
    userId: string
): Promise<NewSession> {
    const owner = await getUser(tx, userId);
    if (!owner || (await mustEnroll(context, tx, client.tenantId, owner))) {
        throw new AuthError("unauthenticated");
    }

    const now = Date.now();
    const existing = (await tx.getAll("authSessions", {
        filter: { userId: { eq: userId } },
    })) as SessionRow[];
    const active = existing
        .filter(session => Date.parse(session.expiresAt) > now)
        .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    const ended = [
        ...existing.filter(session => !active.includes(session)),
        ...active.slice(0, Math.max(active.length - MAX_SESSIONS_PER_USER + 1, 0)),
    ];

    for (const session of ended) {
        await tx.publishEvent({
            name: "AuthSessionRevoked",
            payloadFields: { sessionId: session.id },
        });
    }

    const id = randomUUID();
    const random = randomToken();
    const expiresAt = new Date(now + context.config.ttl.session * 1000);

    await tx.publishEvent({
        name: "AuthSessionCreated",
        payloadFields: {
            sessionId: id,
            userId,
            tokenHash: tokenHash(context, client.tenantId, id, random),
            userAgent: client.userAgent?.slice(0, 512) || null,
            createdAt: new Date(now).toISOString(),
            expiresAt: expiresAt.toISOString(),
        },
    });

    return { id, refreshToken: `${id}.${random}`, expiresAt };
}

/** how a login continues: with a session, or with setting up the required second factor */
export type Started =
    | { type: "session"; user: User; session: NewSession }
    | { type: "setup"; userId: string; credentialVersion: number; link: string | null };

/**
 * Logs in a user who has proven their first factor and has no second one. If they have to have
 * one, there is no session before it is set up. The command has to hold the lock of their
 * credentials.
 *
 * @param link the account of a provider to link to the user, once they are logged in
 */
export async function startSession(
    context: Context,
    tx: Tx,
    client: Client,
    user: User,
    link: string | null = null
): Promise<Started> {
    if (await mustEnroll(context, tx, client.tenantId, user)) {
        const { credentialVersion } = (await getCredentials(tx, user.id))!;
        return { type: "setup", userId: user.id, credentialVersion, link };
    }

    if (link) {
        await tx.publishEvent({
            name: "AuthIdentityLinked",
            payloadFields: { userId: user.id, identity: link },
        });
    }

    return { type: "session", user, session: await createSession(context, tx, client, user.id) };
}

export async function setupChallenge(
    context: Context,
    client: Client,
    { userId, credentialVersion, link }: Started & { type: "setup" }
) {
    const { token } = await createToken(
        context.config,
        "two-factor-setup",
        client.tenantId,
        { userId, credentialVersion, link },
        context.config.ttl.twoFactorSetup
    );

    return token;
}

/** the response of what `startSession` decided, to be called after its command */
export async function finishSession(
    context: Context,
    client: Client,
    started: Started
): Promise<Outcome<LoginResult>> {
    if (started.type === "session") {
        return await loggedIn(context, client, started.session, started.user);
    }

    return outcome({
        status: "two_factor_setup_required" as const,
        challenge: await setupChallenge(context, client, started),
    });
}

/**
 * Ends all sessions of a user, and invalidates the second factor challenges and links which were
 * issued for them. The command has to hold the lock of their credentials.
 */
export async function logOutEverywhere(tx: Tx, userId: string) {
    await revokeSessions(tx, userId);
    await tx.publishEvent({ name: "AuthLoggedOutEverywhere", payloadFields: { userId } });
}

/** ends the sessions of a user, the command has to hold the lock of their credentials */
export async function revokeSessions(tx: Tx, userId: string, except?: string) {
    const sessions = (await tx.getAll("authSessions", {
        filter: { userId: { eq: userId } },
    })) as SessionRow[];

    for (const session of sessions) {
        if (session.id !== except) {
            await tx.publishEvent({
                name: "AuthSessionRevoked",
                payloadFields: { sessionId: session.id },
            });
        }
    }
}

/** an access token for a session, with the scopes the roles of the user have now */
async function issueAccess(
    context: Context,
    tenantId: string,
    session: { id: string; expiresAt: Date },
    user: User
) {
    const scopes = await resolveScopes(context, context.reader(tenantId), user.roles);
    const now = Math.floor(Date.now() / 1000);
    const expiresAt = Math.min(
        now + context.config.ttl.accessToken,
        Math.floor(session.expiresAt.getTime() / 1000)
    );
    const token = await createAccessToken(
        context.config,
        {
            tenantId,
            userId: user.id,
            sessionId: session.id,
            scopes,
            custom: await context.config.claims({ tenantId, user }),
        },
        expiresAt
    );
    const clientSession: ClientSession = {
        id: session.id,
        tenantId,
        user,
        scopes,
        expiresIn: expiresAt - now,
    };

    return {
        clientSession,
        cookie: newCookie(
            context.config,
            tenantId,
            context.config.cookies.accessToken,
            token,
            expiresAt - now
        ),
    };
}

/** the response of a login: both cookies and the session */
export async function loggedIn(
    context: Context,
    client: Client,
    session: NewSession,
    user: User
): Promise<Outcome<LoginResult & { status: "ok" }>> {
    const { clientSession, cookie } = await issueAccess(context, client.tenantId, session, user);
    const { config } = context;

    return outcome({ status: "ok", session: clientSession }, [
        cookie,
        newCookie(
            config,
            client.tenantId,
            config.cookies.refreshToken,
            session.refreshToken,
            Math.floor((session.expiresAt.getTime() - Date.now()) / 1000)
        ),
        newCookie(config, client.tenantId, CHALLENGE_COOKIE, "", 0),
    ]);
}

export function clearedCookies(context: Context, tenantId: string) {
    const { config } = context;
    return [config.cookies.accessToken, config.cookies.refreshToken, CHALLENGE_COOKIE].map(name =>
        newCookie(config, tenantId, name, "", 0)
    );
}

/** a session which is valid right now */
export interface ActiveSession {
    row: SessionRow;
    user: User;
    scopes: string[];
    /** seconds until the access token of the request expires, 0 without one */
    accessExpiresIn: number;
}

async function loadActive(
    context: Context,
    tenantId: string,
    reader: Reader,
    row: SessionRow | null,
    accessExpiresIn: number,
    unenrolled: boolean
): Promise<ActiveSession | null> {
    if (!row || Date.parse(row.expiresAt) <= Date.now()) {
        return null;
    }

    const user = await getUser(reader, row.userId);
    // checked every time: it might be required since after the session was created
    if (
        !user ||
        user.disabled ||
        (!unenrolled && (await mustEnroll(context, reader, tenantId, user)))
    ) {
        return null;
    }

    return {
        row,
        user,
        scopes: await resolveScopes(context, reader, user.roles),
        accessExpiresIn,
    };
}

async function fromRefreshToken(context: Context, client: Client, unenrolled = false) {
    const token = parseCookies(client.cookieHeader).get(context.config.cookies.refreshToken);
    const match = /^([0-9a-f-]{36})\.([A-Za-z0-9_-]{20,100})$/.exec(token ?? "");
    if (!match) {
        return null;
    }

    const [, id, random] = match;
    const reader = context.reader(client.tenantId);
    const row = (await reader.getById("authSessions", id!)) as SessionRow | null;

    // the tenant is part of the hash: the token of another tenant never matches
    if (!row || !safeEqual(row.tokenHash, tokenHash(context, client.tenantId, id!, random!))) {
        return null;
    }

    return await loadActive(context, client.tenantId, reader, row, 0, unenrolled);
}

async function fromAccessToken(context: Context, client: Client, unenrolled = false) {
    const token = client.authorization
        ? /^Bearer (.+)$/i.exec(client.authorization)?.[1]
        : parseCookies(client.cookieHeader).get(context.config.cookies.accessToken);
    const claims = token ? await readAccessToken(context.config, token) : null;

    if (!claims || claims.tenantId !== client.tenantId) {
        return null;
    }

    const reader = context.reader(client.tenantId);
    const row = (await reader.getById("authSessions", claims.sessionId)) as SessionRow | null;

    if (row?.userId !== claims.userId) {
        return null;
    }

    return await loadActive(
        context,
        client.tenantId,
        reader,
        row,
        Math.max(claims.expiresAt - Math.floor(Date.now() / 1000), 0),
        unenrolled
    );
}

/**
 * The session of a request, from its access token or, if that is missing or expired, from its
 * refresh token. Always checked against the database: a revoked session is none.
 *
 * @param unenrolled also a session of a user who has to set up a second factor, to end it
 */
export async function findSession(context: Context, client: Client, unenrolled = false) {
    return (
        (await fromAccessToken(context, client, unenrolled)) ??
        (await fromRefreshToken(context, client, unenrolled))
    );
}

/** @throws AuthError `unauthenticated` without a valid session */
export async function requireSession(context: Context, client: Client) {
    const session = await findSession(context, client);
    if (!session) {
        throw new AuthError("unauthenticated");
    }

    return session;
}

/**
 * The session of the refresh token of a request. For everything which leads to credentials which
 * outlive an access token: with `requireSession`, whoever got hold of an access token for its few
 * minutes could turn it into a lasting access.
 *
 * @throws AuthError `unauthenticated` without a valid refresh token
 */
export async function requireRefreshSession(context: Context, client: Client) {
    const session = await fromRefreshToken(context, client);
    if (!session) {
        throw new AuthError(
            "unauthenticated",
            (await fromAccessToken(context, client))
                ? `this needs the refresh cookie '${context.config.cookies.refreshToken}' of the session, an access token alone is not enough. Send the cookies of the user's request`
                : undefined
        );
    }

    return session;
}

/**
 * The session of a request, which has to come with its refresh token. For what changes credentials,
 * other users or roles.
 *
 * @throws AuthError `unauthenticated` without a session or without its refresh token
 */
export async function requireFullSession(context: Context, client: Client) {
    const session = await requireSession(context, client);
    if ((await requireRefreshSession(context, client)).row.id !== session.row.id) {
        throw new AuthError(
            "unauthenticated",
            "the access token and the refresh cookie belong to different sessions"
        );
    }

    return session;
}

/** a new access token. Only for the refresh token: an access token cannot extend itself */
export async function refreshSession(context: Context, client: Client) {
    const session = await fromRefreshToken(context, client);
    if (!session) {
        throw new AuthError("unauthenticated");
    }

    const { clientSession, cookie } = await issueAccess(
        context,
        client.tenantId,
        { id: session.row.id, expiresAt: new Date(session.row.expiresAt) },
        session.user
    );

    return outcome({ session: clientSession }, [cookie]);
}

export async function currentSession(context: Context, client: Client) {
    const session = await findSession(context, client);

    return outcome({
        session: session
            ? ({
                  id: session.row.id,
                  tenantId: client.tenantId,
                  user: session.user,
                  scopes: session.scopes,
                  expiresIn: session.accessExpiresIn,
              } satisfies ClientSession)
            : null,
    });
}

export async function logout(context: Context, client: Client) {
    const session = await findSession(context, client, true);

    if (session) {
        await context.command(client.tenantId, async tx => {
            await tx.getById("authCredentials", session.user.id);

            if (await tx.getById("authSessions", session.row.id)) {
                await tx.publishEvent({
                    name: "AuthSessionRevoked",
                    payloadFields: { sessionId: session.row.id },
                });
            }
        });
    }

    return outcome({ status: "ok" as const }, clearedCookies(context, client.tenantId));
}

export async function logoutAll(context: Context, client: Client) {
    const session = await requireSession(context, client);

    await context.command(client.tenantId, async tx => {
        if (await tx.getById("authCredentials", session.user.id)) {
            await logOutEverywhere(tx, session.user.id);
        }
    });

    return outcome({ status: "ok" as const }, clearedCookies(context, client.tenantId));
}

export async function listSessions(context: Context, client: Client) {
    const session = await requireSession(context, client);
    const rows = (await context.reader(client.tenantId).getAll("authSessions", {
        filter: { userId: { eq: session.user.id } },
    })) as SessionRow[];

    return outcome({
        sessions: rows
            .filter(row => Date.parse(row.expiresAt) > Date.now())
            .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
            .map(({ id, userAgent, createdAt, expiresAt }) => ({
                id,
                userAgent,
                createdAt,
                expiresAt,
                current: id === session.row.id,
            })),
    });
}

export async function revokeSession(context: Context, client: Client, sessionId: string) {
    const session = await requireSession(context, client);

    await context.command(client.tenantId, async tx => {
        await tx.getById("authCredentials", session.user.id);
        const row = (await tx.getById("authSessions", sessionId)) as SessionRow | null;

        // the same for the sessions of others, whose ids are nobody's business
        if (row?.userId !== session.user.id) {
            throw new AuthError("session_not_found");
        }

        await tx.publishEvent({ name: "AuthSessionRevoked", payloadFields: { sessionId } });
    });

    return outcome(
        { status: "ok" as const },
        sessionId === session.row.id ? clearedCookies(context, client.tenantId) : []
    );
}
