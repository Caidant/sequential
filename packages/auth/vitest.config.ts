import { workflow } from "@workflow/vitest";
import tsconfigPaths from "vite-tsconfig-paths";
import { defineConfig } from "vitest/config";

export default defineConfig({
    plugins: [tsconfigPaths(), workflow()],
    test: {
        environment: "node",
        testTimeout: 60_000,
        hookTimeout: 60_000,
        setupFiles: ["./test/setup.ts"],
        globalSetup: ["./test/globalSetup.ts"],
        include: ["./*.test.ts", "./{schema,server,react,next,test}/**/*.test.ts"],
        // all test files share one database, other test runs are kept out by the global setup
        fileParallelism: false,
        env: {
            WORKFLOW_SPEC_VERSION: "8",
            VERCEL_DEPLOYMENT_ID: "test-deployment",
            DATABASE_URL: "postgresql://postgres:change-me@localhost:5432",
            REDIS_URL: "redis://127.0.0.1:6379",
            JWT_SECRET: "test-jwt-secret-which-is-long-enough",
        },
    },
});
