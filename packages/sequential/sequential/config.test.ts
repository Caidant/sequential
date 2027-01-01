import { SignJWT } from "jose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { defineEvent, defineProjection, newSequential } from "@/index";
import type { SequentialConfig } from "@/index";
import { databaseUrl, filesSecret, withConfig } from "@/sequential/config";
import { migrate } from "@/sequential/db/migration";
import { runInTransaction } from "@/sequential/db/postgres";
import { publish, subscribe } from "@/sequential/db/redis";
import { notifyProjectionChanges, projectionChannel } from "@/sequential/events/notify";
import { subscriptionUrl } from "@/sequential/subscription/protocol";

// the other tests get a config from their environment variables, these test the real behaviour
vi.unmock("@/sequential/configStore");

const url = process.env.DATABASE_URL!;
const migrateTestDatabase = () => withConfig({ database: { url } }, migrate);

const changed = defineEvent({ name: "ConfigChanged", payloadFields: { id: "ID" } });
const things = defineProjection([changed], {
    name: "configThings",
    dataTableName: "config_things",
    fields: { name: "String" },
    upsert: { ConfigChanged: "id" },
    logic: () => ({ name: "" }),
});
const newSq = (config?: SequentialConfig) => newSequential([changed], [things], [], config);

const post = (secret: string) =>
    new Request("http://localhost/x", {
        method: "POST",
        headers: { authorization: `Bearer ${secret}` },
        body: "{}",
    });

afterEach(() => {
    vi.unstubAllEnvs();
});

describe("database", () => {
    const unreachable = "postgresql://postgres:nope@127.0.0.1:1";

    beforeAll(migrateTestDatabase);

    it("connects to the url of the config", async () => {
        await expect(
            newSq({ database: { url }, deployments: { id: "dpl" } }).schema.status()
        ).resolves.toBeDefined();
    });

    it("keeps the connections of instances with different urls apart", async () => {
        const reachable = newSq({ database: { url }, deployments: { id: "dpl" } });
        await reachable.schema.status();

        await expect(
            newSq({ database: { url: unreachable }, deployments: { id: "dpl" } }).schema.status()
        ).rejects.toThrow();
        await expect(reachable.schema.status()).resolves.toBeDefined();
    });

    it("defaults to the database of compose.yaml in development", () => {
        vi.stubEnv("NODE_ENV", "development");

        expect(databaseUrl()).toBe("postgresql://postgres:change-me@localhost:5432");
        expect(withConfig({ database: { url: "postgresql://own" } }, databaseUrl)).toBe(
            "postgresql://own"
        );
    });

    it.each(["production", "test", ""])("has no default if NODE_ENV is '%s'", async nodeEnv => {
        vi.stubEnv("NODE_ENV", nodeEnv);

        await expect(newSq({ deployments: { id: "dpl" } }).schema.status()).rejects.toThrow(
            "the config `database.url` is required"
        );
    });
});

describe("deployments", () => {
    const newSqWith = (deployments: SequentialConfig["deployments"]) =>
        newSq({ database: { url }, deployments });

    beforeAll(migrateTestDatabase);

    it("uses the id of the config", async () => {
        expect(await newSqWith({ id: "dpl_config" }).schema.status()).toEqual({
            status: "notStarted",
            deploymentId: null,
        });
    });

    it("does not read the id from the environment, also not in development", async () => {
        vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_env");
        vi.stubEnv("NODE_ENV", "development");

        await expect(newSqWith({}).schema.status()).rejects.toThrow(
            "the config `deployments.id` is required"
        );
    });

    it.each([0, -1, NaN])("rejects a maxAgeHours of %s", async maxAgeHours => {
        await expect(newSqWith({ maxAgeHours }).schema.cleanup()).rejects.toThrow(
            "`deployments.maxAgeHours` has to be a positive number"
        );
    });

    it("does not read the max age from the environment", async () => {
        vi.stubEnv("SEQUENTIAL_DEPLOYMENT_MAX_AGE_HOURS", "invalid");

        await expect(newSqWith({}).schema.cleanup()).resolves.toEqual({
            rolledBack: [],
            failed: [],
        });
    });
});

describe("secrets", () => {
    const long = (name: string) => name.padEnd(32, "x");

    beforeEach(() => {
        vi.stubEnv("SEQUENTIAL_DEPLOY_SECRET", long("env-deploy"));
        vi.stubEnv("SEQUENTIAL_WEBHOOK_SECRET", long("env-webhook"));
        vi.stubEnv("CRON_SECRET", long("env-cron"));
    });

    const sq = newSq({
        database: { url },
        secrets: { deploy: long("deploy"), webhook: long("webhook"), cron: long("cron") },
    });

    it.each(["handlePromote", "handleRollback"] as const)(
        "%s only accepts the deploy secret of the config",
        async handler => {
            expect((await sq.schema[handler](post(long("env-deploy")))).status).toBe(401);
            // authorized, the body is what is missing
            expect((await sq.schema[handler](post(long("deploy")))).status).toBe(400);
        }
    );

    it("handleDeploy rejects the secret of the variable", async () => {
        const response = await sq.schema.handleDeploy(post(long("env-deploy")), async () => {});

        expect(response.status).toBe(401);
    });

    it("the cleanup accepts the deploy and the cron secret of the config", async () => {
        for (const secret of [long("deploy"), long("cron")]) {
            expect((await sq.schema.handleCleanup(post(secret))).status).toBe(200);
        }
        for (const secret of [long("env-deploy"), long("env-cron")]) {
            expect((await sq.schema.handleCleanup(post(secret))).status).toBe(401);
        }
    });

    it("the webhook only accepts the secret of the config", async () => {
        expect((await sq.schema.handleEventWebhook(post(long("env-webhook")))).status).toBe(401);
        expect((await sq.schema.handleEventWebhook(post(long("webhook")))).status).not.toBe(401);
    });

    it("are not read from the environment and have no defaults, also not in development", async () => {
        vi.stubEnv("NODE_ENV", "development");
        const { schema } = newSq();

        await expect(schema.handlePromote(post("x"))).rejects.toThrow(
            "the config `secrets.deploy` is required"
        );
        await expect(schema.handleCleanup(post("x"))).rejects.toThrow(
            "the config `secrets.deploy` or `secrets.cron` is required"
        );
        await expect(schema.handleEventWebhook(post("x"))).rejects.toThrow(
            "the config `secrets.webhook` is required"
        );
    });

    describe("which can be guessed", () => {
        const short = "x".repeat(31);
        const schemaWith = (secrets: SequentialConfig["secrets"]) =>
            newSq({ database: { url }, deployments: { id: "dpl-short" }, secrets }).schema;
        const message = (key: string) =>
            `the config \`secrets.${key}\` has to be at least 32 characters long`;

        // only there if one of these tests fails, others would send their events to it
        afterAll(() =>
            withConfig({ database: { url } }, () =>
                runInTransaction("sequential", async db => {
                    await db.query("DELETE FROM deployment WHERE id = 'dpl-short';");
                })
            )
        );

        it("are rejected where they are used", async () => {
            await expect(schemaWith({ deploy: short }).handlePromote(post(short))).rejects.toThrow(
                message("deploy")
            );
            await expect(
                schemaWith({ webhook: short }).handleEventWebhook(post(short))
            ).rejects.toThrow(message("webhook"));
            // a good one does not make up for the other
            await expect(
                schemaWith({ deploy: long("deploy"), cron: short }).handleCleanup(post(short))
            ).rejects.toThrow(message("cron"));
            expect(() => withConfig({ secrets: { files: short } }, filesSecret)).toThrow(
                message("files")
            );
        });

        it.each(["deploy", "webhook", "cron", "files"])(
            "fail the deployment before anything is stored: %s",
            async key => {
                const start = vi.fn();

                await expect(
                    schemaWith({ [key]: short }).deploy("http://localhost/x", start)
                ).rejects.toThrow(message(key));

                expect(start).not.toHaveBeenCalled();
                expect(
                    await withConfig({ database: { url } }, () =>
                        runInTransaction("sequential", async db => {
                            const { rows } = await db.query(
                                "SELECT id FROM deployment WHERE id = 'dpl-short';"
                            );
                            return rows;
                        })
                    )
                ).toEqual([]);
            }
        );

        it("also fail the deployment for the secret of the JWT", async () => {
            await expect(
                newSq({
                    database: { url },
                    deployments: { id: "dpl-short" },
                    auth: { jwtSecret: short },
                }).schema.deploy("http://localhost/x", async () => {})
            ).rejects.toThrow("`auth.jwtSecret` has to be at least 32 characters long");
        });
    });
});

describe("auth", () => {
    const secret = "a-config-secret-which-is-long-enough";
    const envSecret = "an-env-secret-which-is-long-enough!!";

    const request = (headers: HeadersInit = {}) =>
        new Request(
            subscriptionUrl("http://localhost/sub", {
                kind: "all",
                projectionName: "configThings",
            }),
            { headers }
        );
    const token = (key: string) =>
        new SignJWT({ tenantId: "config_test" })
            .setProtectedHeader({ alg: "HS256" })
            .setExpirationTime("5m")
            .sign(new TextEncoder().encode(key));
    const status = async (config: SequentialConfig, headers: HeadersInit) => {
        const response = await newSq({
            database: { url },
            redis: { url: "redis://localhost:6379" },
            ...config,
        }).handleSubscription(request(headers));
        await response.body?.cancel();
        return response.status;
    };

    beforeEach(() => {
        // the stream of an accepted request fails, as the tenant does not exist
        vi.spyOn(console, "error").mockImplementation(() => {});
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("verifies tokens with the secret of the config", async () => {
        const config = { auth: { jwtSecret: secret } };

        expect(await status(config, { authorization: `Bearer ${await token(secret)}` })).toBe(200);
        expect(await status(config, { authorization: `Bearer ${await token(envSecret)}` })).toBe(
            401
        );
    });

    it("does not accept a secret from the environment", async () => {
        vi.stubEnv("SEQUENTIAL_JWT_SECRET", envSecret);
        const headers = { authorization: `Bearer ${await token(envSecret)}` };

        expect(await status({ auth: { jwtSecret: secret } }, headers)).toBe(401);
        expect(await status({ auth: { jwksUrl: "http://127.0.0.1:1" } }, headers)).toBe(401);
    });

    it("reads the token from the cookie of the config", async () => {
        const config = { auth: { jwtSecret: secret, cookie: "session" } };
        const value = await token(secret);

        expect(await status(config, { cookie: `session=${value}` })).toBe(200);
        expect(await status(config, { cookie: `sequential-token=${value}` })).toBe(401);
    });

    it.each([
        ["without a token", {}],
        ["with a token", { authorization: "Bearer something" }],
    ])("fails if neither a secret nor a jwks url is configured, %s", async (_, headers) => {
        vi.stubEnv("SEQUENTIAL_JWT_SECRET", envSecret);

        await expect(newSq().handleSubscription(request(headers))).rejects.toThrow(
            "the config `auth.jwtSecret` or `auth.jwksUrl` is required"
        );
    });

    it("needs no key with an own resolveContext", async () => {
        const response = await newSq({
            database: { url },
            redis: { url: "redis://localhost:6379" },
        }).handleSubscription(request(), {
            resolveContext: () => ({ tenantId: "config_test", caller: { superuser: true } }),
        });
        await response.body?.cancel();

        expect(response.status).toBe(200);
    });

    it("requires one of the two keys in the type of the config", () => {
        // @ts-expect-error neither jwtSecret nor jwksUrl
        newSq({ auth: { cookie: "session" } });
    });
});

describe("redis", () => {
    const config = { redis: { url: "redis://localhost:6379" } };
    const tenantId = "config_redis";

    it("publishes changes to the redis of the config", async () => {
        const received: unknown[] = [];
        const unsubscribe = await withConfig(config, () =>
            subscribe(projectionChannel(tenantId), message => received.push(message))
        );

        try {
            const change = { projectionName: "configThings", id: "t1" };
            await withConfig(config, () => notifyProjectionChanges(tenantId, [change as never]));

            await vi.waitFor(() => expect(received).toEqual([{ tenantId, ...change }]));
        } finally {
            await unsubscribe();
        }
    });

    it("can publish on its own", async () => {
        await expect(
            withConfig(config, () => publish(projectionChannel(tenantId), {}))
        ).resolves.toBeUndefined();
    });

    it("is required to subscribe", async () => {
        vi.stubEnv("REDIS_URL", "redis://localhost:6379");

        await expect(subscribe(projectionChannel(tenantId), () => {})).rejects.toThrow(
            "the config `redis.url` is required"
        );
    });
});
