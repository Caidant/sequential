/** the commands which are used, of a redis server or of Upstash over http */
export interface RedisStore {
    /** false if the key exists already */
    setIfNew(key: string, ttlSeconds: number): Promise<boolean>;
    /** counts up, the counter is gone `ttlSeconds` after it was started */
    increment(key: string, ttlSeconds: number): Promise<{ count: number; ttlSeconds: number }>;
    delete(key: string): Promise<void>;
}

interface Commands {
    setNx(key: string, value: string, ttlSeconds: number): Promise<boolean>;
    incr(key: string): Promise<number>;
    ttl(key: string): Promise<number>;
    expire(key: string, seconds: number): Promise<unknown>;
    del(key: string): Promise<unknown>;
}

const stores = new Map<string, RedisStore>();

export function redisStore(url: string, token: string | undefined): RedisStore {
    const key = JSON.stringify([url, token]);
    let store = stores.get(key);

    if (!store) {
        store = newStore(newCommands(url, token));
        stores.set(key, store);
    }

    return store;
}

function newStore(commands: Commands): RedisStore {
    return {
        setIfNew: (key, ttlSeconds) => commands.setNx(key, "1", ttlSeconds),
        increment: async (key, ttlSeconds) => {
            // the counter is created with its expiry, so that none can stay forever
            await commands.setNx(key, "0", ttlSeconds);
            const count = await commands.incr(key);
            let ttl = await commands.ttl(key);

            if (ttl < 0) {
                // it expired between the two commands, and was created again without an expiry
                await commands.expire(key, ttlSeconds);
                ttl = ttlSeconds;
            }

            return { count, ttlSeconds: ttl };
        },
        delete: async key => {
            await commands.del(key);
        },
    };
}

function newCommands(url: string, token: string | undefined): Commands {
    const { protocol } = new URL(url);

    if (protocol !== "redis:" && protocol !== "rediss:") {
        const client = (async () => {
            const { Redis } = await import("@upstash/redis");
            return new Redis({ url, token });
        })();

        return {
            setNx: async (key, value, ttlSeconds) =>
                (await (await client).set(key, value, { nx: true, ex: ttlSeconds })) !== null,
            incr: async key => (await client).incr(key),
            ttl: async key => (await client).ttl(key),
            expire: async (key, seconds) => (await client).expire(key, seconds),
            del: async key => (await client).del(key),
        };
    }

    const connect = async () => {
        const { createClient } = await import("redis");
        const client = createClient({ url });
        client.on("error", error => console.error("Redis client error", error));
        await client.connect();
        return client;
    };

    let connection: ReturnType<typeof connect> | undefined;
    const client = () =>
        (connection ??= connect().catch(error => {
            // try again with the next request
            connection = undefined;
            throw error;
        }));

    return {
        setNx: async (key, value, ttlSeconds) =>
            (await (
                await client()
            ).set(key, value, {
                condition: "NX",
                expiration: { type: "EX", value: ttlSeconds },
            })) !== null,
        incr: async key => (await client()).incr(key),
        ttl: async key => (await client()).ttl(key),
        expire: async (key, seconds) => (await client()).expire(key, seconds),
        del: async key => (await client()).del(key),
    };
}
