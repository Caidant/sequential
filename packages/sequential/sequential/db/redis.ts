import { Redis } from "@upstash/redis";
import { createClient } from "redis";
import { redisSettings } from "@/sequential/config";

type DirectRedisClient = ReturnType<typeof createClient>;
type HttpRedisClient = InstanceType<typeof Redis>;

type Connection =
    { http: HttpRedisClient } | { http: null; getPublisher: () => Promise<DirectRedisClient> };

/** by url and token, as every instance of sequential can have its own redis */
const connections = new Map<string, Connection>();

function getConnection(): Connection {
    const settings = redisSettings();
    if (!settings) {
        throw new Error("the config `redis.url` is required");
    }

    const key = JSON.stringify([settings.url, settings.token]);
    let connection = connections.get(key);
    if (!connection) {
        connection = newConnection(settings.url, settings.token);
        connections.set(key, connection);
    }

    return connection;
}

function newConnection(url: string, token: string | undefined): Connection {
    const { protocol } = new URL(url);

    if (protocol !== "redis:" && protocol !== "rediss:") {
        return { http: new Redis({ url, token }) };
    }

    let publisher: Promise<DirectRedisClient> | undefined;

    return {
        http: null,
        getPublisher: () =>
            (publisher ??= (async () => {
                const client = createClient({ url });
                client.on("error", error => console.error("Redis client error", error));
                await client.connect();
                return client as DirectRedisClient;
            })()),
    };
}

export async function publish<T>(channel: string, data: T) {
    const connection = getConnection();

    if (connection.http) {
        await connection.http.publish(channel, data);
        return;
    }

    const publisher = await connection.getPublisher();
    await publisher.publish(channel, JSON.stringify(data));
}

export async function subscribe<T>(channel: string, callback: (message: T) => void) {
    const connection = getConnection();

    if (connection.http) {
        const subscriber = connection.http.subscribe<T>(channel);
        subscriber.on("error", error => console.error("Redis subscription error", error));
        subscriber.on("message", message => callback(message.message));

        return () => subscriber.unsubscribe();
    }

    const publisher = await connection.getPublisher();
    const subscriber = publisher.duplicate();
    subscriber.on("error", error => console.error("Redis subscription error", error));
    await subscriber.connect();
    await subscriber.subscribe(channel, message => {
        callback(JSON.parse(message) as T);
    });

    return async () => {
        await subscriber.unsubscribe(channel);
        await subscriber.quit();
    };
}
