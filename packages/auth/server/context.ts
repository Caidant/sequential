import { waitUntil } from "@vercel/functions";
import { OWNER_ROLE } from "@/schema/scopes";
import { AuthError } from "@/shared/errors";
import type { User } from "@/shared/types";
import type { Config } from "./config";
import { keyedHash } from "./crypto";
import type { RateLimits } from "./options";
import { redisStore, type RedisStore } from "./redis";

type Superuser = { superuser: true };

/** how this package reads and writes: as superuser, after its own checks */
export const SYSTEM: Superuser = { superuser: true };

type Filter = { filter?: Record<string, object> };
type Page = { pagination: { perPage: number } };

/** the functions of a command of sequential which are used, without the types of a schema */
export interface Tx {
    publishEvent(event: { name: string; payloadFields: Record<string, unknown> }): Promise<void>;
    lock(name: string): Promise<void>;
    getById(projection: string, id: string): Promise<any>;
    getAll(projection: string, params?: Filter): Promise<any[]>;
    getPaginated(projection: string, params: Page): Promise<{ data: any[] }>;
}

/** the functions of sequential which are used, without the types of a schema */
export interface Sq {
    command<Result>(
        tenantId: string,
        caller: Superuser,
        logic: (tx: Tx) => Promise<Result>
    ): Promise<Result>;
    getById(tenantId: string, caller: Superuser, projection: string, id: string): Promise<any>;
    getAll(
        tenantId: string,
        caller: Superuser,
        projection: string,
        params?: Filter
    ): Promise<any[]>;
    getPaginated(
        tenantId: string,
        caller: Superuser,
        projection: string,
        params: Page
    ): Promise<{ data: any[] }>;
    tenantExists(tenantId: string): Promise<boolean>;
    invalidate(tenantId: string, caller: Superuser, projection: string, id: string): Promise<void>;
}

export interface CredentialsRow {
    id: string;
    passwordHash: string | null;
    credentialVersion: number;
    totpSecret: string | null;
    totpPendingSecret: string | null;
    recoveryCodes: string[];
    identities: string[];
}

export interface SessionRow {
    id: string;
    userId: string;
    tokenHash: string;
    userAgent: string | null;
    createdAt: string;
    expiresAt: string;
}

export interface RoleRow {
    id: string;
    name: string;
    scopes: string[];
}

export interface InviteRow {
    id: string;
    email: string;
    roles: string[];
    invitedBy: string | null;
    createdAt: string;
    expiresAt: string;
}

/** what is known about the one who sends a request */
export interface Client {
    tenantId: string;
    /** null if it is not known */
    ip: string | null;
    userAgent: string | null;
    /** the cookie header of the request */
    cookieHeader: string | null;
    /** the Authorization header of the request */
    authorization: string | null;
}

/** where data is read from: a command, or outside of one */
export type Reader = Pick<Tx, "getById" | "getAll" | "getPaginated">;

/** the name of the lock of everything which looks at more than one user or creates one */
export const AUTH_LOCK = "sequential-auth";

export interface Context {
    config: Config;
    sq: Sq;
    redis: RedisStore;
    reader(tenantId: string): Reader;
    command<Result>(tenantId: string, logic: (tx: Tx) => Promise<Result>): Promise<Result>;
    /** @throws AuthError `rate_limited` once there were more attempts than allowed */
    limit(tenantId: string, kind: keyof RateLimits, ...parts: string[]): Promise<void>;
    /**
     * A limit per IP. Without an IP there is none: all clients would share it, and one of them
     * could lock out the tenant
     */
    limitIp(tenantId: string, kind: keyof RateLimits, ip: string | null): Promise<void>;
    resetLimit(tenantId: string, kind: keyof RateLimits, ...parts: string[]): Promise<void>;
    /** removes the personal data of a row. To be called after the command which deleted it */
    invalidate(tenantId: string, projection: string, id: string): Promise<void>;
    /**
     * Sends an email without waiting for it: neither a failure nor the time it takes may show in
     * the response. On Vercel the function is kept alive until it is sent.
     */
    sendQuietly(email: Parameters<Config["sendEmail"]>[0]): void;
    /**
     * Whether another email of this kind may go to the address. Says no instead of failing, so
     * that nobody can make requests for the address of someone else fail.
     */
    mayEmail(tenantId: string, kind: string, email: string): Promise<boolean>;
}

export function newContext(config: Config, sq: Sq): Context {
    const redis = redisStore(config.redis.url, config.redis.token);
    const limitKey = (tenantId: string, kind: string, parts: string[]) =>
        `sequential-auth:limit:${tenantId}:${kind}:${keyedHash(config.secret, "rate-limit", ...parts)}`;

    const limit: Context["limit"] = async (tenantId, kind, ...parts) => {
        const { max, windowSeconds } = config.rateLimits[kind];
        const { count, ttlSeconds } = await redis.increment(
            limitKey(tenantId, kind, parts),
            windowSeconds
        );

        if (count > max) {
            throw new AuthError("rate_limited", undefined, Math.max(ttlSeconds, 1));
        }
    };

    return {
        config,
        sq,
        redis,
        reader: tenantId => ({
            getById: (projection, id) => sq.getById(tenantId, SYSTEM, projection, id),
            getAll: (projection, params) => sq.getAll(tenantId, SYSTEM, projection, params),
            getPaginated: (projection, params) =>
                sq.getPaginated(tenantId, SYSTEM, projection, params),
        }),
        command: (tenantId, logic) => sq.command(tenantId, SYSTEM, logic),
        limit,
        limitIp: async (tenantId, kind, ip) => {
            if (ip !== null) {
                await limit(tenantId, kind, ip);
            }
        },
        resetLimit: (tenantId, kind, ...parts) => redis.delete(limitKey(tenantId, kind, parts)),
        invalidate: async (tenantId, projection, id) => {
            try {
                await sq.invalidate(tenantId, SYSTEM, projection, id);
            } catch (error) {
                config.onError(
                    new Error(
                        `the personal data of '${id}' in '${projection}' of tenant '${tenantId}' could not be removed`,
                        { cause: error }
                    )
                );
                throw error;
            }
        },
        sendQuietly: email => {
            waitUntil(config.sendEmail(email).catch(error => config.onError(error)));
        },
        mayEmail: async (tenantId, kind, email) => {
            const { max, windowSeconds } = config.rateLimits.emailPerAddress;
            const { count } = await redis.increment(
                limitKey(tenantId, "emailPerAddress", [kind, email]),
                windowSeconds
            );

            return count <= max;
        },
    };
}

export function userOf(row: any): User {
    return row as User;
}

export async function findUserByEmail(reader: Reader, email: string) {
    const [row] = await reader.getAll("authUsers", { filter: { email: { eq: email } } });
    return row ? userOf(row) : null;
}

export async function getUser(reader: Reader, userId: string) {
    const row = await reader.getById("authUsers", userId);
    return row ? userOf(row) : null;
}

export async function getCredentials(reader: Reader, userId: string) {
    return (await reader.getById("authCredentials", userId)) as CredentialsRow | null;
}

export async function getRuntimeRoles(reader: Reader) {
    return (await reader.getAll("authRoles")) as RoleRow[];
}

/** the scopes of one role. Roles which do not exist (anymore) have none */
export function scopesOfRole(config: Config, runtimeRoles: RoleRow[], role: string) {
    if (role === OWNER_ROLE) {
        return [...config.definition.scopes];
    }

    if (Object.hasOwn(config.definition.roles, role)) {
        return [...config.definition.roles[role]!];
    }

    // a scope which is not assignable anymore is gone from the runtime roles too
    const runtime = runtimeRoles.find(r => r.id === role);
    return (runtime?.scopes ?? []).filter(scope =>
        config.definition.assignableScopes.includes(scope)
    );
}

export function scopesOfRoles(config: Config, runtimeRoles: RoleRow[], roles: string[]) {
    return [...new Set(roles.flatMap(role => scopesOfRole(config, runtimeRoles, role)))].sort();
}

export async function resolveScopes(context: Context, reader: Reader, roles: string[]) {
    const needsRuntimeRoles = roles.some(
        role => role !== OWNER_ROLE && !Object.hasOwn(context.config.definition.roles, role)
    );

    return scopesOfRoles(
        context.config,
        needsRuntimeRoles ? await getRuntimeRoles(reader) : [],
        roles
    );
}

/** whether the app requires a second factor of this user */
export async function twoFactorRequired(
    context: Context,
    reader: Reader,
    tenantId: string,
    user: User
) {
    return await context.config.twoFactorRequired({
        tenantId,
        user,
        scopes: await resolveScopes(context, reader, user.roles),
    });
}

/** whether the user may not be logged in before they have set up a second factor */
export async function mustEnroll(context: Context, reader: Reader, tenantId: string, user: User) {
    return !user.twoFactorEnabled && (await twoFactorRequired(context, reader, tenantId, user));
}

export function roleExists(config: Config, runtimeRoles: RoleRow[], role: string) {
    return Object.hasOwn(config.definition.roles, role) || runtimeRoles.some(r => r.id === role);
}
