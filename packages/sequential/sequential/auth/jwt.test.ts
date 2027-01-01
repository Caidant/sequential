import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { defineEvent, defineProjection, newSequential } from "@/index";
import { withConfig } from "@/sequential/config";
import type { SequentialConfig } from "@/sequential/configTypes";
import { subscriptionUrl } from "@/sequential/subscription/protocol";
import { contextFromJwt, UnauthorizedError } from "./jwt";

const secret = "a-secret-which-is-long-enough-for-hs256";
const key = new TextEncoder().encode(secret);

const changed = defineEvent({ name: "JwtChanged", payloadFields: { id: "ID" } });
const things = defineProjection([changed], {
    name: "jwtThings",
    dataTableName: "jwt_things",
    fields: { name: "String" },
    upsert: { JwtChanged: "id" },
    logic: () => ({ name: "" }),
});
const sq = newSequential([changed], [things], []);

const token = (claims: Record<string, unknown>, expires: string | null = "5m") => {
    const jwt = new SignJWT(claims).setProtectedHeader({ alg: "HS256" });
    return (expires ? jwt.setExpirationTime(expires) : jwt).sign(key);
};

const bearer = (value: string) =>
    new Request("http://localhost/x", {
        headers: { authorization: `Bearer ${value}` },
    });
const cookie = (value: string, name = "sequential-token") =>
    new Request("http://localhost/x", { headers: { cookie: `a=1; ${name}=${value}; b=2` } });

describe("contextFromJwt", () => {
    afterEach(() => {
        vi.unstubAllEnvs();
    });

    describe("with a secret", () => {
        beforeEach(() => {
            vi.stubEnv("SEQUENTIAL_JWT_SECRET", secret);
        });

        it("returns the tenant and the scopes of the caller", async () => {
            expect(
                await contextFromJwt(bearer(await token({ tenantId: "t1", scopes: ["a", "b"] })))
            ).toMatchObject({ tenantId: "t1", caller: { scopes: ["a", "b"] } });
        });

        it("passes all claims on to the caller, also nested ones", async () => {
            const { caller } = await contextFromJwt(
                bearer(await token({ tenantId: "t1", org: { ids: ["o1", "o2"] }, level: 3 }))
            );

            expect(caller.claims).toMatchObject({
                tenantId: "t1",
                org: { ids: ["o1", "o2"] },
                level: 3,
            });
        });

        it("has no scopes without the claim", async () => {
            expect(await contextFromJwt(bearer(await token({ tenantId: "t1" })))).toMatchObject({
                tenantId: "t1",
                caller: { scopes: [] },
            });
        });

        it("returns a superuser, who needs no scopes", async () => {
            expect(
                await contextFromJwt(bearer(await token({ tenantId: "t1", superuser: true })))
            ).toMatchObject({ tenantId: "t1", caller: { superuser: true } });
        });

        it("reads the token from the cookie, the header wins", async () => {
            const good = await token({ tenantId: "t1", scopes: ["a"] });

            expect((await contextFromJwt(cookie(good))).tenantId).toBe("t1");
            expect((await contextFromJwt(cookie(good, "custom"), "custom")).tenantId).toBe("t1");

            const both = new Request("http://localhost/x", {
                headers: {
                    authorization: `Bearer ${await token({ tenantId: "header" })}`,
                    cookie: `sequential-token=${good}`,
                },
            });
            expect((await contextFromJwt(both)).tenantId).toBe("header");
        });

        it("rejects requests without a valid token", async () => {
            const other = await new SignJWT({ tenantId: "t1" })
                .setProtectedHeader({ alg: "HS256" })
                .setExpirationTime("5m")
                .sign(new TextEncoder().encode("another-secret-which-is-long-enough!!"));
            const unsigned = `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(
                `{"tenantId":"t1","exp":${Math.floor(Date.now() / 1000) + 300}}`
            ).toString("base64url")}.`;

            for (const request of [
                new Request("http://localhost/x"),
                bearer("garbage"),
                bearer(other),
                bearer(unsigned),
                bearer(await token({ tenantId: "t1" }, "-1m")),
                bearer(await token({ tenantId: "t1" }, null)),
                new Request("http://localhost/x", { headers: { authorization: "Basic abc" } }),
                cookie("garbage"),
                // not decodable
                cookie("%"),
                cookie("garbage", "other-cookie"),
            ]) {
                await expect(contextFromJwt(request)).rejects.toThrow(UnauthorizedError);
            }
        });

        it("rejects invalid claims", async () => {
            for (const claims of [
                {},
                { tenantId: 1 },
                { tenantId: "t1", scopes: "a" },
                { tenantId: "t1", scopes: [1] },
                { tenantId: "t1", superuser: "yes" },
            ]) {
                await expect(contextFromJwt(bearer(await token(claims)))).rejects.toThrow(
                    UnauthorizedError
                );
            }
        });

        it("answers the subscription with 401, without opening a stream", async () => {
            const request = (headers?: HeadersInit) =>
                new Request(
                    subscriptionUrl("http://localhost/sub", {
                        kind: "all",
                        projectionName: "jwtThings",
                    }),
                    { headers }
                );

            expect((await sq.handleSubscription(request())).status).toBe(401);
            expect(
                (await sq.handleSubscription(request({ authorization: "Bearer garbage" }))).status
            ).toBe(401);
            expect(
                (await sq.handleSubscription(request({ cookie: "sequential-token=%" }))).status
            ).toBe(401);
        });

        it("does not tell without a valid token which projections and queries exist", async () => {
            const respond = async (read: object, headers?: HeadersInit) => {
                const response = await sq.handleSubscription(
                    new Request(
                        `http://localhost/sub?request=${encodeURIComponent(JSON.stringify(read))}`,
                        { headers }
                    )
                );
                return { status: response.status, body: await response.json() };
            };
            const unauthorized = { status: 401, body: { error: "unauthorized" } };
            const unknown = { kind: "all", projectionName: "nope" };

            expect(await respond({ kind: "all", projectionName: "jwtThings" })).toEqual(
                unauthorized
            );
            expect(await respond(unknown)).toEqual(unauthorized);
            expect(await respond({ kind: "queryAll", queryName: "nope" })).toEqual(unauthorized);

            const authorization = `Bearer ${await token({ tenantId: "t1" })}`;
            expect((await respond(unknown, { authorization })).status).toBe(400);
        });
    });

    describe("with keys", () => {
        let server: Server;
        let url: string;
        let privateKey: CryptoKey;

        beforeAll(async () => {
            const pair = await generateKeyPair("RS256");
            privateKey = pair.privateKey;
            const jwks = {
                keys: [{ ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256" }],
            };
            server = createServer((_, response) => {
                response.setHeader("content-type", "application/json");
                response.end(JSON.stringify(jwks));
            });
            await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
            url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/jwks.json`;
        });

        afterAll(() => {
            server.close();
        });

        const signed = (claims: Record<string, unknown>, signingKey = privateKey, kid = "k1") =>
            new SignJWT(claims)
                .setProtectedHeader({ alg: "RS256", kid })
                .setExpirationTime("5m")
                .sign(signingKey);

        it("verifies the token with the keys of the url", async () => {
            vi.stubEnv("SEQUENTIAL_JWKS_URL", url);

            expect(
                await contextFromJwt(bearer(await signed({ tenantId: "t1", scopes: ["a"] })))
            ).toMatchObject({ tenantId: "t1", caller: { scopes: ["a"] } });
        });

        it("rejects tokens which another key signed", async () => {
            vi.stubEnv("SEQUENTIAL_JWKS_URL", url);
            const { privateKey: stranger } = await generateKeyPair("RS256");

            await expect(
                contextFromJwt(bearer(await signed({ tenantId: "t1" }, stranger)))
            ).rejects.toThrow(UnauthorizedError);
            await expect(
                contextFromJwt(bearer(await signed({ tenantId: "t1" }, privateKey, "unknown")))
            ).rejects.toThrow(UnauthorizedError);
        });

        it("only accepts the algorithms which belong to a configured key", async () => {
            // a shared secret token is no token for keys, and the other way around
            vi.stubEnv("SEQUENTIAL_JWKS_URL", url);
            await expect(contextFromJwt(bearer(await token({ tenantId: "t1" })))).rejects.toThrow(
                UnauthorizedError
            );

            vi.unstubAllEnvs();
            vi.stubEnv("SEQUENTIAL_JWT_SECRET", secret);
            await expect(contextFromJwt(bearer(await signed({ tenantId: "t1" })))).rejects.toThrow(
                UnauthorizedError
            );
        });

        it("checks the issuer and the audience", async () => {
            const context = async (claims: Record<string, unknown>) =>
                withConfig(
                    { auth: { jwksUrl: url, issuer: "https://idp.test", audience: "app" } },
                    async () =>
                        await contextFromJwt(bearer(await signed({ tenantId: "t1", ...claims })))
                );

            expect((await context({ iss: "https://idp.test", aud: "app" })).tenantId).toBe("t1");
            // the token of another app, signed with the same keys
            await expect(context({ iss: "https://idp.test", aud: "other" })).rejects.toThrow(
                UnauthorizedError
            );
        });

        it("accepts both if both are configured", async () => {
            vi.stubEnv("SEQUENTIAL_JWKS_URL", url);
            vi.stubEnv("SEQUENTIAL_JWT_SECRET", secret);

            expect((await contextFromJwt(bearer(await signed({ tenantId: "a" })))).tenantId).toBe(
                "a"
            );
            expect((await contextFromJwt(bearer(await token({ tenantId: "b" })))).tenantId).toBe(
                "b"
            );
        });
    });

    describe("with an issuer and an audience", () => {
        const context = async (auth: object, claims: Record<string, unknown>) =>
            withConfig(
                { auth: { jwtSecret: secret, ...auth } } as SequentialConfig,
                async () => await contextFromJwt(bearer(await token({ tenantId: "t1", ...claims })))
            );

        it.each([
            [{ issuer: "https://a.test" }, { iss: "https://a.test" }],
            [{ issuer: ["https://a.test", "https://b.test"] }, { iss: "https://b.test" }],
            [{ audience: "app" }, { aud: "app" }],
            [{ audience: "app" }, { aud: ["other", "app"] }],
            [{ audience: ["app", "admin"] }, { aud: "admin" }],
            [
                { issuer: "a", audience: "app" },
                { iss: "a", aud: "app" },
            ],
        ])("with %j accepts %j", async (auth, claims) => {
            expect((await context(auth, claims)).tenantId).toBe("t1");
        });

        it.each([
            [{ issuer: "https://a.test" }, { iss: "https://b.test" }],
            [{ issuer: "https://a.test" }, {}],
            [{ audience: "app" }, { aud: "other" }],
            [{ audience: "app" }, {}],
            [
                { issuer: "a", audience: "app" },
                { iss: "a", aud: "other" },
            ],
            [
                { issuer: "a", audience: "app" },
                { iss: "b", aud: "app" },
            ],
        ])("with %j rejects %j", async (auth, claims) => {
            await expect(context(auth, claims)).rejects.toThrow(UnauthorizedError);
        });

        // e.g. a missing environment variable, the check must not be skipped by that
        it.each([
            [{ issuer: undefined }, "`auth.issuer`"],
            [{ issuer: "" }, "`auth.issuer`"],
            [{ issuer: [] }, "`auth.issuer`"],
            [{ audience: undefined }, "`auth.audience`"],
            [{ audience: ["app", ""] }, "`auth.audience`"],
        ])("fails with the empty setting %j", async (auth, message) => {
            const error = await context(auth, { iss: "a", aud: "app" }).catch(e => e);

            expect(error).toBeInstanceOf(Error);
            expect(error).not.toBeInstanceOf(UnauthorizedError);
            expect(error.message).toContain(message);
        });
    });

    it("does not accept a secret which can be guessed", async () => {
        const verify = (jwtSecret: string) =>
            withConfig({ auth: { jwtSecret } }, () => contextFromJwt(bearer("garbage")));

        await expect(verify("x".repeat(31))).rejects.toThrow(
            "`auth.jwtSecret` has to be at least 32 characters long"
        );
        await expect(verify("x".repeat(32))).rejects.toThrow(UnauthorizedError);
    });

    it("fails without being unauthorized if nothing is configured", async () => {
        vi.stubEnv("SEQUENTIAL_JWT_SECRET", "");
        vi.stubEnv("SEQUENTIAL_JWKS_URL", "");

        const error = await contextFromJwt(bearer(await token({ tenantId: "t1" }))).catch(e => e);

        expect(error).toBeInstanceOf(Error);
        expect(error).not.toBeInstanceOf(UnauthorizedError);
        expect(error.message).toContain("`auth.jwtSecret` or `auth.jwksUrl` is required");
    });
});
