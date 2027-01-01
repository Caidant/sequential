import { describe, expect, it, vi } from "vitest";
import { redisStore } from "./redis";

const upstash = vi.hoisted(() => ({
    calls: [] as unknown[][],
    set: null as string | null,
}));

vi.mock("@upstash/redis", () => ({
    Redis: class {
        constructor(options: unknown) {
            upstash.calls.push(["new", options]);
        }
        async set(...args: unknown[]) {
            upstash.calls.push(["set", ...args]);
            return upstash.set;
        }
        async incr(key: string) {
            upstash.calls.push(["incr", key]);
            return 4;
        }
        async ttl() {
            return -1;
        }
        async expire(...args: unknown[]) {
            upstash.calls.push(["expire", ...args]);
        }
        async del(key: string) {
            upstash.calls.push(["del", key]);
        }
    },
}));

describe.each([["redis"], ["upstash"]])("redis store (%s)", kind => {
    if (kind === "redis") {
        const store = redisStore(process.env.REDIS_URL!, undefined);
        const key = () => `test_auth:${crypto.randomUUID()}`;

        it("sets a key once", async () => {
            const name = key();

            expect(await store.setIfNew(name, 5)).toBe(true);
            expect(await store.setIfNew(name, 5)).toBe(false);

            await store.delete(name);
            expect(await store.setIfNew(name, 5)).toBe(true);
            await store.delete(name);
        });

        it("counts atomically, with an expiry", async () => {
            const name = key();

            const results = await Promise.all(
                Array.from({ length: 20 }, () => store.increment(name, 30))
            );

            expect(results.map(r => r.count).sort((a, b) => a - b)).toEqual(
                Array.from({ length: 20 }, (_, index) => index + 1)
            );
            for (const result of results) {
                expect(result.ttlSeconds).toBeGreaterThan(0);
                expect(result.ttlSeconds).toBeLessThanOrEqual(30);
            }
            await store.delete(name);
        });
    } else {
        const store = redisStore("https://upstash.example", "token");

        it("talks to Upstash for an http url", async () => {
            upstash.set = "OK";
            expect(await store.setIfNew("a", 5)).toBe(true);
            upstash.set = null;
            expect(await store.setIfNew("a", 5)).toBe(false);

            expect(upstash.calls).toContainEqual([
                "new",
                { url: "https://upstash.example", token: "token" },
            ]);
            expect(upstash.calls).toContainEqual(["set", "a", "1", { nx: true, ex: 5 }]);
        });

        it("gives a counter which lost its expiry a new one", async () => {
            expect(await store.increment("b", 60)).toEqual({ count: 4, ttlSeconds: 60 });
            expect(upstash.calls).toContainEqual(["expire", "b", 60]);
        });
    }
});
