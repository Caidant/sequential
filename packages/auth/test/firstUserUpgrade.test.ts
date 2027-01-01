// tenants whose users existed before the first-user setup did
import { Client } from "pg";
import { expect, it, vi } from "vitest";
import { auth } from "./app/sequential";
import { sqAfter, sqBefore } from "./app/upgrade";
import { applyEventsAfter } from "./app/workflows/applyEventsAfter";
import { applyEventsBefore } from "./app/workflows/applyEventsBefore";
import { jwtSecret, newTenantId, password, root, secret } from "./helpers";

// databases of its own: this deploys other schemas than the other tests
Object.assign(globalThis, { sequentialDatabasePrefix: "test_auth_upgrade_" });

const server = (sq: typeof sqAfter | typeof sqBefore) =>
    auth.server(sq, {
        secret,
        jwtSecret,
        baseUrl: "http://localhost:3000",
        redis: { url: process.env.REDIS_URL },
        tenant: () => null,
        sendEmail: () => undefined,
        firstUser: true,
    });

async function deploy(sq: { schema: (typeof sqAfter)["schema"] }, workflow: () => Promise<void>) {
    const id = await sq.schema.deploy("", workflow);
    await vi.waitFor(() => sq.schema.promote(id), { timeout: 60_000, interval: 250 });
}

it("they are closed after the deploy, also if all of their users were deleted before", async () => {
    const client = new Client({ connectionString: `${process.env.DATABASE_URL}/postgres` });
    await client.connect();
    await client.query("CREATE DATABASE test_auth_upgrade_sequential;");
    await client.end();

    await deploy(sqBefore, applyEventsBefore);

    const before = server(sqBefore);
    const withUser = newTenantId();
    await before.admin.createTenant(withUser, { email: "owner@corp.test", password });

    const withDeletedUser = newTenantId();
    const invited = await before.admin.createTenant(withDeletedUser, { email: "x@corp.test" });
    await before.admin.revokeInvite(withDeletedUser, (invited as { inviteId: string }).inviteId);
    const member = await before.admin.createUser(withDeletedUser, {
        email: "gone@corp.test",
        roles: [],
    });
    await before.admin.deleteUser(withDeletedUser, member.id);
    expect(await sqBefore.getAll(withDeletedUser, root, "authUsers")).toEqual([]);

    const neverUsed = newTenantId();
    const pending = await before.admin.createTenant(neverUsed, { email: "y@corp.test" });
    await before.admin.revokeInvite(neverUsed, (pending as { inviteId: string }).inviteId);

    await deploy(sqAfter, applyEventsAfter);

    const after = server(sqAfter);
    const available = async (tenantId: string) =>
        (await after.call("GET first-user", undefined, { headers: new Headers(), tenantId })).data
            .available;

    expect(await available(withUser)).toBe(false);
    expect(await available(withDeletedUser)).toBe(false);
    await expect(
        after.call(
            "POST first-user",
            { email: "late@corp.test", password },
            { headers: new Headers(), tenantId: withDeletedUser }
        )
    ).rejects.toMatchObject({ code: "first_user_closed" });
    expect(await available(neverUsed)).toBe(true);
}, 180_000);
