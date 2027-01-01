import type { Context, InviteRow, Tx } from "./context";

/**
 * Closes the invitations of an address, to be called in the command in which a user gets it: they
 * would be a ticket for another account once the user changes their address.
 *
 * @returns their ids, for `invalidateInvites` after the command
 */
export async function closeInvitesFor(tx: Tx, email: string) {
    const open = (await tx.getAll("authInvites", {
        filter: { email: { eq: email } },
    })) as InviteRow[];

    for (const invite of open) {
        await tx.publishEvent({ name: "AuthInviteClosed", payloadFields: { inviteId: invite.id } });
    }

    return open.map(invite => invite.id);
}

/** removes the address from closed invitations. A failure is reported by the context */
export async function invalidateInvites(context: Context, tenantId: string, ids: string[]) {
    for (const id of ids) {
        await context.invalidate(tenantId, "authInvites", id).catch(() => undefined);
    }
}
