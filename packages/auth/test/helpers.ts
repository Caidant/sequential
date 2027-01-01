// an app with its browser, as far as the tests need one
import { randomBytes } from "node:crypto";
import { expect, vi } from "vitest";
import type { AuthEmail, AuthEmailType, AuthServerOptions } from "@/index";
import type { AuthServer } from "@/server";
import { auth, sq } from "./app/sequential";
import { applyEvents } from "./app/workflows/applyEvents";

export { auth, sq };

type Types = NonNullable<typeof auth.$types>;

export const root = { superuser: true } as const;
export const password = "correct horse battery";
export const secret = "test-auth-secret-which-is-long-enough";
export const jwtSecret = process.env.JWT_SECRET!;

export const emails: AuthEmail[] = [];

export function lastEmail<T extends AuthEmailType>(type: T, to?: string) {
    const email = emails.findLast(e => e.type === type && (!to || e.to === to));
    expect(email, `an email '${type}' was sent`).toBeDefined();
    return email as Extract<AuthEmail, { type: T }>;
}

export function newServer(options: Partial<AuthServerOptions<Types>> = {}) {
    return auth.server(sq, {
        secret,
        jwtSecret,
        baseUrl: tenantId => `http://${tenantId}.localhost:3000`,
        redis: { url: process.env.REDIS_URL },
        tenant: request => {
            const host = new URL(request.url).hostname;
            return host.endsWith(".localhost") ? host.slice(0, -".localhost".length) : null;
        },
        registration: "open",
        sendEmail: email => {
            emails.push(email);
        },
        minResponseMs: 0,
        onError: () => undefined,
        ...options,
    });
}

export const authServer = newServer();

let deployed = false;

export async function deploy() {
    if (deployed) {
        return;
    }

    if ((await sq.schema.status().catch(() => null))?.status !== "promoted") {
        const id = await sq.schema.deploy("", applyEvents);
        await vi.waitFor(() => sq.schema.promote(id), { timeout: 30_000 });
    }

    deployed = true;
}

export function newTenantId() {
    return `t${randomBytes(6).toString("hex")}`;
}

/** a tenant with an owner */
export async function newTenant(email = "owner@example.com") {
    await deploy();
    const tenantId = newTenantId();
    const result = await authServer.admin.createTenant(tenantId, { email, password });
    return { tenantId, ownerId: (result as { userId: string }).userId };
}

let nextIp = 1;

/** sends requests like the browser of a user: it keeps cookies and sends its origin */
export class Browser {
    cookies = new Map<string, string>();
    ip = `10.${randomBytes(1)[0]}.${randomBytes(1)[0]}.${nextIp++}`;
    userAgent = "Test Browser";

    readonly tenantId: string;
    readonly server: AuthServer<Types>;

    constructor(tenantId: string, server: AuthServer<Types> = authServer) {
        this.tenantId = tenantId;
        this.server = server;
    }

    get origin() {
        return `http://${this.tenantId}.localhost:3000`;
    }

    headers(extra: Record<string, string> = {}) {
        return new Headers({
            origin: this.origin,
            host: `${this.tenantId}.localhost:3000`,
            "x-forwarded-proto": "http",
            "x-forwarded-for": this.ip,
            "user-agent": this.userAgent,
            ...(this.cookies.size
                ? { cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ") }
                : {}),
            ...extra,
        });
    }

    store(response: Response) {
        for (const header of response.headers.getSetCookie()) {
            const [pair] = header.split(";");
            const separator = pair!.indexOf("=");
            const name = pair!.slice(0, separator);

            if (/;\s*Max-Age=0(;|$)/.test(header)) {
                this.cookies.delete(name);
            } else {
                this.cookies.set(name, pair!.slice(separator + 1));
            }
        }

        return response;
    }

    async get(path: string) {
        return this.store(
            await this.server.handlers.GET(
                new Request(`${this.origin}/api/auth/${path}`, { headers: this.headers() })
            )
        );
    }

    async post(path: string, body: unknown = {}, headers: Record<string, string> = {}) {
        return this.store(
            await this.server.handlers.POST(
                new Request(`${this.origin}/api/auth/${path}`, {
                    method: "POST",
                    headers: this.headers({ "content-type": "application/json", ...headers }),
                    body: JSON.stringify(body),
                })
            )
        );
    }

    /** posts and expects a success */
    async ok<Result = any>(path: string, body: unknown = {}): Promise<Result> {
        const response = await this.post(path, body);
        const data = (await response.json()) as any;
        expect(data.error, `POST ${path}`).toBeUndefined();
        expect(response.status).toBe(200);
        return data as Result;
    }

    /** posts and returns the code of the error */
    async fails(path: string, body: unknown = {}, headers: Record<string, string> = {}) {
        return errorCode(await this.post(path, body, headers));
    }

    login(email = "owner@example.com", pass = password) {
        return this.ok("login", { email, password: pass });
    }

    session() {
        return this.server.getSession(this.headers());
    }
}

export async function errorCode(response: Response) {
    const data = (await response.json()) as { error?: { code: string } };
    return data.error?.code ?? `no error, status ${response.status}`;
}

/** a user of the tenant, created by trusted code, with a browser they are logged in with */
export async function newUser(
    tenantId: string,
    email: string,
    roles: string[] = ["member"],
    server = authServer
) {
    const user = await server.admin.createUser(tenantId, {
        email,
        password,
        roles,
        emailVerified: true,
    });
    const browser = new Browser(tenantId, server);
    await browser.login(email);

    return { id: user.id, browser };
}
