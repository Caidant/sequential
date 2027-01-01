// what changes other users or roles needs the refresh cookie of the session, which apps send
// without doing anything for it
import { beforeAll, describe, expect, it } from "vitest";
import type { AuthEndpoint } from "@/index";
import { newAuthReact } from "@/react";
import type { auth } from "./app/sequential";
import {
    authServer,
    Browser,
    emails,
    lastEmail,
    newTenant,
    newUser,
    password,
    root,
    sq,
} from "./helpers";

let tenantId: string;
let owner: Browser;
let count = 0;

beforeAll(async () => {
    ({ tenantId } = await newTenant());
    owner = new Browser(tenantId);
    await owner.login();
});

const address = () => `target${++count}@example.com`;
const member = () =>
    authServer.admin.createUser(tenantId, { email: address(), password, roles: ["member"] });
const newRole = async () => {
    const { role } = await owner.ok("roles", { name: `role ${++count}`, scopes: [] });
    return role.id as string;
};
const user = (id: string) => authServer.admin.getUser(tenantId, id);
const role = (id: string) => sq.getById(tenantId, root, "authRoles", id);

interface Case {
    path: string;
    /** prepares what the call is about: the input, and whether the call has had an effect */
    prepare: () => Promise<{ input: object; done: () => Promise<boolean> }>;
}

const cases: Case[] = [
    {
        path: "invites",
        prepare: async () => {
            const email = address();
            return {
                input: { email, roles: [] },
                done: async () => emails.some(e => e.type === "invite" && e.to === email),
            };
        },
    },
    {
        path: "invites/revoke",
        prepare: async () => {
            const email = address();
            const { inviteId } = await authServer.admin.invite(tenantId, { email, roles: [] });
            expect(lastEmail("invite", email).token).toBeTruthy();
            return {
                input: { inviteId },
                done: async () => !(await sq.getById(tenantId, root, "authInvites", inviteId)),
            };
        },
    },
    {
        path: "users/update",
        prepare: async () => {
            const { id } = await member();
            return {
                input: { userId: id, name: "Renamed" },
                done: async () => (await user(id))?.name === "Renamed",
            };
        },
    },
    {
        path: "users/roles",
        prepare: async () => {
            const { id } = await member();
            return {
                input: { userId: id, roles: ["support"] },
                done: async () => !!(await user(id))?.roles.includes("support"),
            };
        },
    },
    {
        path: "users/disable",
        prepare: async () => {
            const { id } = await member();
            return { input: { userId: id }, done: async () => !!(await user(id))?.disabled };
        },
    },
    {
        path: "users/enable",
        prepare: async () => {
            const { id } = await member();
            await authServer.admin.disableUser(tenantId, id);
            return { input: { userId: id }, done: async () => !(await user(id))?.disabled };
        },
    },
    {
        path: "users/delete",
        prepare: async () => {
            const { id } = await member();
            return { input: { userId: id }, done: async () => !(await user(id)) };
        },
    },
    {
        path: "roles",
        prepare: async () => {
            const name = `created ${++count}`;
            return {
                input: { name, scopes: [] },
                done: async () =>
                    (await sq.getAll(tenantId, root, "authRoles")).some(r => r.name === name),
            };
        },
    },
    {
        path: "roles/update",
        prepare: async () => {
            const id = await newRole();
            const name = `renamed ${++count}`;
            return { input: { id, name }, done: async () => (await role(id))?.name === name };
        },
    },
    {
        path: "roles/delete",
        prepare: async () => {
            const id = await newRole();
            return { input: { id }, done: async () => !(await role(id)) };
        },
    },
];

describe.each(cases)("POST $path", ({ path, prepare }) => {
    const bearer = () => ({ authorization: `Bearer ${owner.cookies.get("sequential-token")}` });

    it("is refused with a Bearer token alone, and says what is missing", async () => {
        const { input, done } = await prepare();

        const response = await new Browser(tenantId).post(path, input, bearer());

        expect(response.status).toBe(401);
        expect(await response.json()).toEqual({
            error: {
                code: "unauthenticated",
                message: expect.stringContaining("needs the refresh cookie 'sequential-refresh'"),
            },
        });
        expect(await done()).toBe(false);
    });

    it("is refused with the access cookie alone", async () => {
        const { input, done } = await prepare();
        const client = new Browser(tenantId);
        client.cookies.set("sequential-token", owner.cookies.get("sequential-token")!);

        expect(await client.fails(path, input)).toBe("unauthenticated");
        expect(await done()).toBe(false);
    });

    it("is refused with the refresh cookie of another session", async () => {
        const { input, done } = await prepare();
        const other = await newUser(tenantId, address());

        expect(await other.browser.fails(path, input, bearer())).toBe("unauthenticated");
        expect(await done()).toBe(false);
    });

    it("works for a same-origin fetch of the browser", async () => {
        const { input, done } = await prepare();

        await owner.ok(path, input);

        expect(await done()).toBe(true);
    });

    it("works with the hooks' client", async () => {
        const { input, done } = await prepare();
        const { client } = newAuthReact<typeof auth>({
            fetch: (async (url: string, init: RequestInit) => {
                const target = url.slice("/api/auth/".length);
                return init.method === "GET"
                    ? await owner.get(target)
                    : await owner.post(target, JSON.parse(init.body as string));
            }) as typeof fetch,
        });

        await client.post(path as "users/delete", input as { userId: string });

        expect(await done()).toBe(true);
    });

    it("works with authServer.call and the headers of the request", async () => {
        const { input, done } = await prepare();
        // what `headers()` of Next.js gives a server action or a route handler
        const headers = new Headers({
            host: `${tenantId}.localhost:3000`,
            "x-forwarded-proto": "http",
            cookie: owner.headers().get("cookie")!,
        });

        await authServer.call(`POST ${path}` as AuthEndpoint, input as never, { headers });

        expect(await done()).toBe(true);
    });

    it("works with authServer.call after withFreshSession renewed the access token", async () => {
        const { input, done } = await prepare();
        const request = new Request(`${owner.origin}/admin`, {
            headers: {
                cookie: `sequential-refresh=${owner.cookies.get("sequential-refresh")}`,
                host: `${tenantId}.localhost:3000`,
                "x-forwarded-proto": "http",
            },
        });

        await authServer.withFreshSession(request, async headers => {
            await authServer.call(`POST ${path}` as AuthEndpoint, input as never, { headers });
            return new Response("ok");
        });

        expect(await done()).toBe(true);
    });
});

describe("authServer.admin", () => {
    it("needs no session", async () => {
        const { id } = await member();

        await authServer.admin.setRoles(tenantId, id, ["support"]);
        await authServer.admin.disableUser(tenantId, id);
        await authServer.admin.deleteUser(tenantId, id);

        expect(await user(id)).toBeNull();
    });
});
