// The setup of a new tenant: whoever comes first becomes its owner, if the app allows it.
import { OWNER_ROLE } from "@/schema/scopes";
import { AuthError } from "@/shared/errors";
import { AUTH_LOCK, type Client, type Context, type Reader } from "./context";
import { hashPassword } from "./crypto";
import { insertUser } from "./flows";
import { asName, asNewPassword, asUserFields, normalizeEmail } from "./input";
import { invalidateInvites } from "./invites";
import { finishSession, outcome, startSession } from "./sessions";

/**
 * Whether the tenant never had a user and has no invitation, which might be the one of its owner.
 * In a command, it has to hold AUTH_LOCK, which everything does which creates a user or an
 * invitation.
 */
async function isOpen(reader: Reader) {
    // `authUserHistory` keeps a row for every user there ever was
    for (const projection of ["authUserHistory", "authUsers", "authInvites"]) {
        const page = await reader.getPaginated(projection, { pagination: { perPage: 1 } });
        if (page.data.length) {
            return false;
        }
    }

    return true;
}

export async function firstUserState(context: Context, client: Client) {
    const { tenantId } = client;
    if (!(await context.config.firstUserAllowed(tenantId))) {
        return outcome({ available: false });
    }
    // reading from a tenant which does not exist is not possible, and must not create it
    if (!(await context.sq.tenantExists(tenantId))) {
        return outcome({ available: true });
    }

    return outcome({ available: await isOpen(context.reader(tenantId)) });
}

export async function createFirstUser(
    context: Context,
    client: Client,
    input: Record<string, unknown>
) {
    const { config } = context;
    const { tenantId } = client;
    if (!(await config.firstUserAllowed(tenantId))) {
        throw new AuthError("first_user_closed");
    }

    // everything which can fail comes before the command, which creates the tenant
    const email = normalizeEmail(input.email);
    const password = asNewPassword(config, input.password);
    const name = asName(input.name);
    const fields = asUserFields(config, input.fields, "user");
    await context.limitIp(tenantId, "tokenPerIp", client.ip);

    // before the password is hashed, so that a closed setup costs nothing
    if ((await context.sq.tenantExists(tenantId)) && !(await isOpen(context.reader(tenantId)))) {
        throw new AuthError("first_user_closed");
    }

    const passwordHash = await hashPassword(config.secret, password);

    const result = await context.command(tenantId, async tx => {
        await tx.lock(AUTH_LOCK);
        // what counts is what is true now that nobody else can create a user
        if (!(await isOpen(tx))) {
            throw new AuthError("first_user_closed");
        }

        const { user, closedInvites } = await insertUser(tx, {
            email,
            name,
            passwordHash,
            roles: [OWNER_ROLE],
            // nobody has shown that the address is theirs
            emailVerified: false,
            identity: null,
            fields,
        });

        return { closedInvites, started: await startSession(context, tx, client, user) };
    });

    await invalidateInvites(context, tenantId, result.closedInvites);
    return await finishSession(context, client, result.started);
}
