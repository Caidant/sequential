import { beforeAll, describe, expect, it } from "vitest";
import { Browser, newTenant, password } from "./helpers";

describe("login", () => {
    let tenantId: string;

    beforeAll(async () => {
        ({ tenantId } = await newTenant());
    });

    it("logs in with email and password and sets both cookies", async () => {
        const browser = new Browser(tenantId);
        const result = await browser.login();

        expect(result.status).toBe("ok");
        expect(result.session.user.email).toBe("owner@example.com");
        expect(result.session.user.roles).toEqual(["owner"]);
        expect(browser.cookies.has("sequential-token")).toBe(true);
        expect(browser.cookies.has("sequential-refresh")).toBe(true);

        const session = await browser.session();
        expect(session?.scopes).toContain("auth:owner");
        expect(session?.scopes).toContain("billing:manage");
    });

    it("rejects a wrong password", async () => {
        const browser = new Browser(tenantId);
        expect(
            await browser.fails("login", { email: "owner@example.com", password: password + "!" })
        ).toBe("invalid_credentials");
        expect(browser.cookies.size).toBe(0);
    });
});
