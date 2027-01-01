import { decodeJwt } from "jose";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { Browser, errorCode, newServer, newTenant, password } from "./helpers";

describe("claims", () => {
    let tenantId: string;
    let ownerId: string;

    beforeAll(async () => {
        ({ tenantId, ownerId } = await newTenant());
    });

    it("puts the claims of the app into the access token, next to the ones of the auth", async () => {
        const server = newServer({
            claims: ({ user }) => ({ org: { ids: ["o1", "o2"] }, mine: user.id }),
        });
        const browser = new Browser(tenantId, server);
        await browser.login();
        const claims = decodeJwt(browser.cookies.get("sequential-token")!);

        expect(claims).toMatchObject({
            org: { ids: ["o1", "o2"] },
            mine: ownerId,
            tenantId,
            sub: ownerId,
            scopes: expect.any(Array),
        });
    });

    it("asks again for every new token, so a changed membership arrives with the next renewal", async () => {
        let ids = ["o1"];
        const server = newServer({ claims: () => ({ org: { ids } }) });
        const browser = new Browser(tenantId, server);
        await browser.login();
        expect(decodeJwt(browser.cookies.get("sequential-token")!).org).toEqual({ ids: ["o1"] });

        ids = ["o1", "o3"];
        await browser.post("refresh");

        expect(decodeJwt(browser.cookies.get("sequential-token")!).org).toEqual({
            ids: ["o1", "o3"],
        });
    });

    it("gives the caller of getSession the claims too, as fresh as the call", async () => {
        let ids = ["o1"];
        const server = newServer({ claims: () => ({ org: { ids } }) });
        const browser = new Browser(tenantId, server);
        await browser.login();

        ids = ["o9"];
        const session = await server.getSession(browser.headers());

        expect(session?.caller).toMatchObject({
            claims: { org: { ids: ["o9"] }, tenantId, sub: ownerId },
        });
    });

    it("rejects a claim which would replace one of the auth, and logs nobody in", async () => {
        const onError = vi.fn();
        const server = newServer({ claims: () => ({ scopes: ["auth:owner"] }), onError });
        const browser = new Browser(tenantId, server);
        const response = await browser.post("login", { email: "owner@example.com", password });

        expect(response.status).toBe(500);
        expect(await errorCode(response)).toBe("internal_error");
        expect(onError).toHaveBeenCalledWith(
            expect.objectContaining({ message: expect.stringContaining("'scopes'") })
        );
        expect(browser.cookies.has("sequential-token")).toBe(false);
    });

    it("rejects the claim which would make every user a superuser", async () => {
        for (const superuser of [true, false]) {
            const onError = vi.fn();
            const server = newServer({ claims: () => ({ superuser }), onError });
            const browser = new Browser(tenantId, server);
            const response = await browser.post("login", { email: "owner@example.com", password });

            expect(response.status).toBe(500);
            expect(onError).toHaveBeenCalledWith(
                expect.objectContaining({ message: expect.stringContaining("'superuser'") })
            );
            expect(browser.cookies.has("sequential-token")).toBe(false);
        }
    });

    it("rejects claims which are not an object", async () => {
        const onError = vi.fn();
        const server = newServer({ claims: () => ["a"] as never, onError });
        const browser = new Browser(tenantId, server);
        const response = await browser.post("login", { email: "owner@example.com", password });

        expect(response.status).toBe(500);
        expect(onError).toHaveBeenCalled();
    });
});
