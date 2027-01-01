import { vi } from "vitest";
import type * as configStore from "@/sequential/configStore";
import type { SequentialConfig } from "@/sequential/configTypes";

// the tests drop tables, also ones of tenants they did not create, so they get databases of their own
Object.assign(globalThis, { sequentialDatabasePrefix: "test_" });

// What an app does with its environment variables. It is used where a test passes no config, and
// read on every access, so that tests can change it with `vi.stubEnv`.
const env = (name: string) => process.env[name] || undefined;

const envConfig: SequentialConfig = {
    database: {
        get url() {
            return env("DATABASE_URL");
        },
    },
    redis: {
        get url() {
            return env("REDIS_URL");
        },
    },
    auth: {
        get jwtSecret() {
            return env("SEQUENTIAL_JWT_SECRET");
        },
        get jwksUrl() {
            return env("SEQUENTIAL_JWKS_URL");
        },
    },
    secrets: {
        get deploy() {
            return env("SEQUENTIAL_DEPLOY_SECRET");
        },
        get webhook() {
            return env("SEQUENTIAL_WEBHOOK_SECRET");
        },
        get cron() {
            return env("CRON_SECRET");
        },
    },
    deployments: {
        get id() {
            return env("VERCEL_DEPLOYMENT_ID");
        },
        get maxAgeHours() {
            const value = env("SEQUENTIAL_DEPLOYMENT_MAX_AGE_HOURS");
            return value === undefined ? undefined : Number(value);
        },
    },
};

vi.mock("@/sequential/configStore", async importOriginal => {
    const original = await importOriginal<typeof configStore>();

    return {
        ...original,
        currentConfig: () => {
            const config = original.storedConfig();
            return config && Object.keys(config).length ? config : envConfig;
        },
    };
});
