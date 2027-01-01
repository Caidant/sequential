import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withSequential } from "@/next";

// the workflow starts its builder when the config is used, here only its input matters
vi.mock("workflow/next", () => ({ withWorkflow: vi.fn((config: unknown) => config) }));

let dir: string;

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "with-sequential-"));
    writeFileSync(join(dir, "sequential.ts"), "export const sq = {};");
    vi.spyOn(process, "cwd").mockReturnValue(dir);
});

afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
});

const options = { sequential: "./sequential" };

describe("withSequential", () => {
    it("keeps the config and adds the packages which must not be bundled", () => {
        const config = withSequential(
            { reactStrictMode: true, serverExternalPackages: ["sharp", "pg"] } as never,
            options
        ) as unknown as { reactStrictMode: boolean; serverExternalPackages: string[] };

        expect(config.reactStrictMode).toBe(true);
        expect(config.serverExternalPackages).toEqual(["sharp", "pg", "redis", "@upstash/redis"]);
    });

    it("also wraps a config which is a function", async () => {
        const wrapped = withSequential(
            (async (phase: string) => ({
                env: { phase },
            })) as never,
            options
        ) as unknown as (
            phase: string,
            context: object
        ) => Promise<{ env: { phase: string }; serverExternalPackages: string[] }>;

        const config = await wrapped("phase-production-build", {});

        expect(config.env).toEqual({ phase: "phase-production-build" });
        expect(config.serverExternalPackages).toEqual(["pg", "redis", "@upstash/redis"]);
    });

    it("writes the routes into the project", () => {
        mkdirSync(join(dir, "app"));

        withSequential({} as never, options);

        expect(readdirSync(join(dir, "app/.well-known/sequential")).sort()).toEqual([
            ".gitignore",
            "applyEvents.ts",
            "archive",
            "cleanup",
            "cleanup-files",
            "deploy",
            "event",
            "files",
            "promote",
            "rollback",
            "subscribe",
        ]);
    });

    it("fails if the module of the project does not exist", () => {
        expect(() => withSequential({} as never, { sequential: "./nope" })).toThrow("./nope");
    });
});
