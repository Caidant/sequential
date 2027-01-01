import { AuthError } from "@/shared/errors";
import {
    AUTH_LOCK,
    getCredentials,
    type Client,
    type Context,
    type CredentialsRow,
    type Reader,
} from "./context";
import { keyedHash } from "./crypto";
import { asString } from "./input";
import { outcome, requireSession } from "./sessions";
import { reauthenticate } from "./twoFactor";

/**
 * How the account of a provider is stored: the id of the provider, and a keyed hash of the id which
 * the provider has for the user.
 */
export function identityOf(context: Context, tenantId: string, provider: string, subject: string) {
    return `${provider}:${keyedHash(context.config.secret, "identity", tenantId, provider, subject)}`;
}

const providerOf = (identity: string) => identity.slice(0, identity.lastIndexOf(":"));

export async function findIdentityOwner(reader: Reader, identity: string) {
    const [row] = (await reader.getAll("authCredentials", {
        filter: { identities: { contains: [identity] } },
    })) as CredentialsRow[];

    return row ?? null;
}

export async function listIdentities(context: Context, client: Client) {
    const session = await requireSession(context, client);
    const credentials = await getCredentials(context.reader(client.tenantId), session.user.id);
    if (!credentials) {
        throw new AuthError("unauthenticated");
    }

    return outcome({
        hasPassword: !!credentials.passwordHash,
        providers: [...new Set(credentials.identities.map(providerOf))],
    });
}

export async function unlinkProvider(
    context: Context,
    client: Client,
    input: Record<string, unknown>
) {
    const session = await requireSession(context, client);
    const provider = asString(input.provider, "provider", 100);
    const checked = await reauthenticate(context, client, session, input);
    const userId = session.user.id;

    await context.command(client.tenantId, async tx => {
        await tx.lock(AUTH_LOCK);
        const credentials = await getCredentials(tx, userId);
        if (!credentials) {
            throw new AuthError("unauthenticated");
        }
        const linked = credentials.identities.filter(i => providerOf(i) === provider);
        if (!linked.length) {
            throw new AuthError("not_found", "the provider is not linked");
        }

        // providers which are not configured anymore are no way to log in
        const remaining = credentials.identities.filter(
            identity =>
                providerOf(identity) !== provider &&
                context.config.providers.some(p => p.id === providerOf(identity))
        );
        if (!credentials.passwordHash && !remaining.length) {
            throw new AuthError("last_login_method");
        }
        if (credentials.credentialVersion !== checked.credentialVersion) {
            throw new AuthError("reauthentication_required");
        }

        for (const identity of linked) {
            await tx.publishEvent({
                name: "AuthIdentityUnlinked",
                payloadFields: { userId, identity },
            });
        }
    });

    return outcome({ status: "ok" as const });
}
