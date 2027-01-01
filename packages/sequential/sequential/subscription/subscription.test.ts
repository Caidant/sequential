import { SignJWT } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { defineEvent, defineProjection, defineQuery, newSequential } from "@/index";
import type { Caller } from "@/schema/types/permission";
import { migrate } from "@/sequential/db/migration";
import { runInTransaction } from "@/sequential/db/postgres";
import { createDataTables } from "@/sequential/deploy/dataTables";
import { ensureTenant } from "@/sequential/events/tenant";
import type { ReadRequest } from "@/sequential/readRequest";
import { openSubscription, type EventSourceConstructor } from "./client";
import { FAILURE_EVENT, SNAPSHOT_EVENT, subscriptionUrl } from "./protocol";

const tenantId = "test-subscription";
const otherTenantId = "test-subscription-other";
const root = { superuser: true } as const;
const reader = { scopes: ["sub:read"] };
const readerWithoutRows = { scopes: [] };

const ownerNamed = defineEvent({
    name: "SubOwnerNamed",
    payloadFields: { ownerId: "ID", name: "String" },
    permissions: { read: ["sub:events"] },
});
const itemAdded = defineEvent({
    name: "SubItemAdded",
    payloadFields: { itemId: "ID", ownerId: "ID", rank: "Int" },
});

const owners = defineProjection([ownerNamed], {
    name: "subOwners",
    dataTableName: "sub_owners",
    fields: { name: "String" },
    history: true,
    upsert: { SubOwnerNamed: "ownerId" },
    permissions: { read: ["sub:read"] },
    logic: event => ({ name: event.payloadFields.name }),
});

const items = defineProjection([itemAdded], {
    name: "subItems",
    dataTableName: "sub_items",
    fields: { rank: "Int", owner: { projection: "subOwners" } },
    index: ["rank"],
    upsert: { SubItemAdded: "itemId" },
    permissions: { read: ["sub:read"] },
    logic: event => ({
        rank: Number(event.payloadFields.rank),
        owner: event.payloadFields.ownerId,
    }),
});

const itemsAbove = defineQuery([items], {
    name: "subItemsAbove",
    projections: ["subItems"],
    sql: "SELECT id, rank FROM sub_items WHERE rank > $minRank ORDER BY id;",
    params: { minRank: "Int" },
    result: { id: "ID", rank: "Int" },
    sort: [{ field: "id" }],
    permissions: { read: ["sub:read"], restrict: [{ claim: "ranks", matchesField: "rank" }] },
});

const sq = newSequential([ownerNamed, itemAdded], [owners, items], [itemsAbove]);

const addItem = (itemId: string, rank = 1, tenant = tenantId) =>
    sq.publishEvent(tenant, root, {
        name: "SubItemAdded",
        payloadFields: { itemId, ownerId: "o1", rank },
    });
const nameOwner = (name: string) =>
    sq.publishEvent(tenantId, root, {
        name: "SubOwnerNamed",
        payloadFields: { ownerId: "o1", name },
    });

/** the stream of a request to the handler, parsed into its events */
async function connect(
    request: ReadRequest,
    caller: Caller = root,
    tenant = tenantId,
    signal?: AbortSignal
) {
    const response = await sq.handleSubscription(
        new Request(subscriptionUrl("http://localhost/sub", request), { signal }),
        { resolveContext: () => ({ tenantId: tenant, caller }) }
    );
    return new SseStream(response);
}

class SseStream {
    private reader: ReadableStreamDefaultReader<string>;
    private buffer = "";

    readonly response: Response;

    constructor(response: Response) {
        this.response = response;
        this.reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    }

    /** the next event, comments are skipped */
    async next(): Promise<{ event: string; data: any } | null> {
        for (;;) {
            const end = this.buffer.indexOf("\n\n");
            if (end >= 0) {
                const block = this.buffer.slice(0, end);
                this.buffer = this.buffer.slice(end + 2);
                const event = /^event: (.*)$/m.exec(block)?.[1];
                const data = /^data: (.*)$/m.exec(block)?.[1];
                if (event && data) {
                    return { event, data: JSON.parse(data) };
                }
                continue;
            }
            const { done, value } = await this.reader.read();
            if (done) {
                return null;
            }
            this.buffer += value;
        }
    }

    async nextSnapshot() {
        const message = await this.next();
        expect(message?.event).toBe(SNAPSHOT_EVENT);
        return message!.data;
    }

    close() {
        return this.reader.cancel();
    }
}

async function cleanUp() {
    await runInTransaction("sequential", async db => {
        await db.query("DELETE FROM projection_deployment_done WHERE tenant_id = ANY($1);", [
            [tenantId, otherTenantId],
        ]);
        await db.query("DELETE FROM tenant WHERE id = ANY($1);", [[tenantId, otherTenantId]]);
    });
}

describe("subscriptions", () => {
    beforeAll(async () => {
        vi.stubEnv("REDIS_URL", "redis://localhost:6379");
        vi.stubEnv("SEQUENTIAL_WEBHOOK_SECRET", "test-secret-which-is-long-enough!!");
        await migrate();
    });

    beforeEach(async () => {
        await cleanUp();

        for (const tenant of [tenantId, otherTenantId]) {
            await ensureTenant(tenant);
            await runInTransaction(`s_${tenant}`, db =>
                db.query(
                    "DROP TABLE IF EXISTS sub_owners, sub_items, event, projection_progress, projection_row_event;"
                )
            );
        }
        await runInTransaction("sequential", async db => {
            await createDataTables(db, {
                events: [ownerNamed, itemAdded],
                projections: [owners, items],
            });

            for (const tenant of [tenantId, otherTenantId]) {
                for (const name of ["sub_owners", "sub_items"]) {
                    await db.query(
                        "INSERT INTO projection_deployment_done (data_table_name, tenant_id) VALUES ($1, $2);",
                        [name, tenant]
                    );
                }
            }
        });
        await nameOwner("Ann");
    });

    afterAll(async () => {
        await cleanUp();
        vi.unstubAllEnvs();
    });

    describe("handler", () => {
        it("sends the entry first and after every change of it", async () => {
            await addItem("i1", 1);
            const stream = await connect({ kind: "byId", projectionName: "subItems", id: "i1" });

            expect(stream.response.headers.get("Content-Type")).toBe("text/event-stream");
            expect(await stream.nextSnapshot()).toEqual({ id: "i1", rank: 1, owner: "o1" });

            await addItem("i1", 5);
            expect(await stream.nextSnapshot()).toEqual({ id: "i1", rank: 5, owner: "o1" });

            await stream.close();
        });

        it("sends null for a missing entry and the entry once it exists", async () => {
            const stream = await connect({ kind: "byId", projectionName: "subItems", id: "i1" });
            expect(await stream.nextSnapshot()).toBeNull();

            await addItem("i1");
            expect(await stream.nextSnapshot()).toEqual({ id: "i1", rank: 1, owner: "o1" });

            await stream.close();
        });

        it("sends the page with the filter, sort and pagination which were asked for", async () => {
            await addItem("i1", 1);
            await addItem("i2", 2);
            const stream = await connect({
                kind: "paginated",
                projectionName: "subItems",
                params: {
                    filter: { rank: { gt: 1 } },
                    sort: [{ field: "rank", direction: "desc" }],
                    pagination: { perPage: 2 },
                },
            });

            const first = await stream.nextSnapshot();
            expect(first.data.map((item: { id: string }) => item.id)).toEqual(["i2"]);
            expect(first.pagination).toMatchObject({ perPage: 2, total: 1 });

            await addItem("i3", 3);
            const second = await stream.nextSnapshot();
            expect(second.data.map((item: { id: string }) => item.id)).toEqual(["i3", "i2"]);
            expect(second.pagination.total).toBe(2);

            await stream.close();
        });

        it("sends the events of an entry, newest first, and again after a new one", async () => {
            const stream = await connect({
                kind: "events",
                projectionName: "subOwners",
                id: "o1",
            });
            const first = await stream.nextSnapshot();

            expect(first.next).toBeNull();
            expect(first.events).toEqual([
                expect.objectContaining({
                    serial: 1,
                    name: "SubOwnerNamed",
                    payloadFields: { ownerId: "o1", name: "Ann" },
                }),
            ]);

            await addItem("i1"); // another projection
            await nameOwner("Bob");

            expect(
                (await stream.nextSnapshot()).events.map((e: any) => e.payloadFields.name)
            ).toEqual(["Bob", "Ann"]);

            await stream.close();
        });

        it("sends the page of the events which was asked for", async () => {
            await nameOwner("Bob");
            await nameOwner("Cid");

            const stream = await connect({
                kind: "events",
                projectionName: "subOwners",
                id: "o1",
                params: { limit: 2, direction: "asc" },
            });
            const page = await stream.nextSnapshot();

            expect(page.events.map((e: any) => e.serial)).toEqual([1, 2]);
            expect(page.next).toBe(2);
            await stream.close();
        });

        it("leaves out the events the caller may not read, and fails without access to the entry", async () => {
            const withoutEvents = await connect(
                { kind: "events", projectionName: "subOwners", id: "o1" },
                reader
            );
            expect(await withoutEvents.nextSnapshot()).toEqual({ events: [], next: null });
            await withoutEvents.close();

            const withEvents = await connect(
                { kind: "events", projectionName: "subOwners", id: "o1" },
                { scopes: ["sub:read", "sub:events"] }
            );
            expect((await withEvents.nextSnapshot()).events).toHaveLength(1);
            await withEvents.close();

            const denied = await connect(
                { kind: "events", projectionName: "subOwners", id: "o1" },
                readerWithoutRows
            );
            expect((await denied.next())?.event).toBe(FAILURE_EVENT);
        });

        it("fails for a projection without history", async () => {
            const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
            const stream = await connect({ kind: "events", projectionName: "subItems", id: "i1" });

            expect((await stream.next())?.event).toBe(FAILURE_EVENT);
            error.mockRestore();
        });

        it("sends all entries", async () => {
            await addItem("i1");
            const stream = await connect({ kind: "all", projectionName: "subItems" });
            expect(await stream.nextSnapshot()).toHaveLength(1);

            await addItem("i2");
            expect(await stream.nextSnapshot()).toHaveLength(2);

            await stream.close();
        });

        it("sends the rows of a query and new ones after a change of its projections", async () => {
            await addItem("i1", 1);
            await addItem("i2", 5);
            const stream = await connect({
                kind: "queryAll",
                queryName: "subItemsAbove",
                params: { minRank: 2 },
            });
            expect(await stream.nextSnapshot()).toEqual([{ id: "i2", rank: 5 }]);

            await nameOwner("Bob"); // not read by the query
            await addItem("i1", 1, otherTenantId); // another tenant
            await addItem("i3", 3);
            expect(await stream.nextSnapshot()).toEqual([
                { id: "i2", rank: 5 },
                { id: "i3", rank: 3 },
            ]);

            await stream.close();
        });

        it("sends a page of a query, which the claims of the caller limit", async () => {
            await addItem("i1", 1);
            await addItem("i2", 2);
            await addItem("i3", 3);
            const stream = await connect(
                {
                    kind: "queryPaginated",
                    queryName: "subItemsAbove",
                    params: { minRank: 0 },
                    pagination: { perPage: 1, page: 2 },
                },
                { ...reader, claims: { ranks: [1, 3] } }
            );

            // i2 is not theirs, so the second page is i3
            expect(await stream.nextSnapshot()).toEqual({
                data: [{ id: "i3", rank: 3 }],
                pagination: {
                    page: 2,
                    perPage: 1,
                    offset: 1,
                    total: 2,
                    nextPage: null,
                    previousPage: 1,
                    nextCursor: null,
                    previousCursor: expect.any(String),
                },
            });

            await addItem("i4", 1);
            expect((await stream.nextSnapshot()).pagination).toMatchObject({ total: 3 });

            await stream.close();
        });

        it("sends the page after a cursor of a query", async () => {
            for (const id of ["i1", "i2", "i3", "i4"]) {
                await addItem(id, 1);
            }
            const request = {
                kind: "queryPaginated",
                queryName: "subItemsAbove",
                params: { minRank: 0 },
            } as const;

            const first = await connect({ ...request, pagination: { perPage: 2 } });
            const { nextCursor } = (await first.nextSnapshot()).pagination;
            await first.close();

            const second = await connect({
                ...request,
                pagination: { perPage: 2, after: nextCursor },
            });
            expect((await second.nextSnapshot()).data).toEqual([
                { id: "i3", rank: 1 },
                { id: "i4", rank: 1 },
            ]);
            await second.close();
        });

        it("applies the permissions of the query, and fails for invalid params", async () => {
            const params = { minRank: 0 };
            const denied = await connect(
                { kind: "queryAll", queryName: "subItemsAbove", params },
                readerWithoutRows
            );
            expect(await denied.next()).toEqual({
                event: FAILURE_EVENT,
                data: { message: "not allowed to run query 'subItemsAbove'" },
            });

            const allowed = await connect(
                { kind: "queryAll", queryName: "subItemsAbove", params },
                reader
            );
            expect(await allowed.nextSnapshot()).toEqual([]);
            await allowed.close();

            const error = vi.spyOn(console, "error").mockImplementation(() => {});
            const invalid = await connect({
                kind: "queryAll",
                queryName: "subItemsAbove",
                params: { minRank: "a" },
            });
            expect(await invalid.next()).toEqual({
                event: FAILURE_EVENT,
                data: { message: "the subscription failed" },
            });
            error.mockRestore();
        });

        it("ignores changes of other entries and projections, and of other tenants", async () => {
            await addItem("i1", 1);
            const stream = await connect({ kind: "byId", projectionName: "subItems", id: "i1" });
            await stream.nextSnapshot();

            await addItem("i2"); // another entry
            await nameOwner("Bob"); // another projection, which is not included
            await addItem("i1", 7, otherTenantId); // another tenant
            await addItem("i1", 2);

            // nothing was sent for the ones before
            expect(await stream.nextSnapshot()).toEqual({ id: "i1", rank: 2, owner: "o1" });

            await stream.close();
        });

        it("skips results which did not change", async () => {
            await addItem("i1", 1);
            const stream = await connect({ kind: "all", projectionName: "subItems" });
            await stream.nextSnapshot();

            await addItem("i1", 1); // same data again
            await addItem("i2", 2);

            expect(await stream.nextSnapshot()).toHaveLength(2);

            await stream.close();
        });

        it("sends a new result if an included entry changes", async () => {
            await addItem("i1");
            const stream = await connect({
                kind: "byId",
                projectionName: "subItems",
                id: "i1",
                params: { include: "owner" },
            });
            expect(await stream.nextSnapshot()).toMatchObject({ owner: { name: "Ann" } });

            await nameOwner("Bob");
            expect(await stream.nextSnapshot()).toMatchObject({ owner: { name: "Bob" } });

            await stream.close();
        });

        it("applies the permissions of the caller", async () => {
            await addItem("i1");
            const stream = await connect(
                { kind: "all", projectionName: "subItems" },
                readerWithoutRows
            );

            const message = await stream.next();
            expect(message).toEqual({
                event: FAILURE_EVENT,
                data: { message: expect.stringContaining("subItems") },
            });
            // the subscription is over
            expect(await stream.next()).toBeNull();

            const allowed = await connect({ kind: "all", projectionName: "subItems" }, reader);
            expect(await allowed.nextSnapshot()).toHaveLength(1);
            await allowed.close();
        });

        it("fails without details if the read fails", async () => {
            const error = vi.spyOn(console, "error").mockImplementation(() => {});
            const stream = await connect({
                kind: "all",
                projectionName: "subItems",
                params: { filter: { notIndexed: 1 } },
            });

            expect(await stream.next()).toEqual({
                event: FAILURE_EVENT,
                data: { message: "the subscription failed" },
            });
            expect(error).toHaveBeenCalled();
            error.mockRestore();
        });

        describe("with limits", () => {
            const limited = (limits: object) =>
                newSequential([ownerNamed, itemAdded], [owners, items], [itemsAbove], {
                    database: { url: process.env.DATABASE_URL },
                    redis: { url: "redis://localhost:6379" },
                    limits,
                });
            const open = (
                instance: ReturnType<typeof limited>,
                caller: Caller,
                request: ReadRequest = { kind: "all", projectionName: "subItems" },
                tenant = tenantId
            ) =>
                instance.handleSubscription(
                    new Request(subscriptionUrl("http://localhost/sub", request)),
                    { resolveContext: () => ({ tenantId: tenant, caller }) }
                );
            const user = (sub?: string) => ({ scopes: ["sub:read"], claims: { sub, ranks: [1] } });
            const queryAll: ReadRequest = {
                kind: "queryAll",
                queryName: "subItemsAbove",
                params: { minRank: 0 },
            };

            it.each([
                ["getAll", { kind: "all", projectionName: "subItems" } as ReadRequest],
                ["queryAll", queryAll],
            ])("fails a live %s with too many rows, also later", async (_, request) => {
                const instance = limited({ liveReadRows: 2 });
                await addItem("i1");
                await addItem("i2");

                for (const caller of [user("u1"), root]) {
                    const stream = new SseStream(await open(instance, caller, request));
                    expect(await stream.nextSnapshot()).toHaveLength(2);

                    await addItem(caller === root ? "i4" : "i3");
                    expect(await stream.next()).toEqual({
                        event: FAILURE_EVENT,
                        data: { message: expect.stringContaining("more than 2 rows") },
                    });
                    await runInTransaction(`s_${tenantId}`, db =>
                        db.query("DELETE FROM sub_items WHERE id IN ('i3', 'i4');")
                    );
                }
            });

            it("does not limit the rows on the server", async () => {
                const instance = limited({ liveReadRows: 1 });
                await addItem("i1");
                await addItem("i2");

                expect(await instance.getAll(tenantId, root, "subItems")).toHaveLength(2);
                expect(
                    await instance.queryAll(tenantId, root, "subItemsAbove", {
                        params: { minRank: 0 },
                    })
                ).toHaveLength(2);
            });

            it("rejects more live reads of a user, until one is closed", async () => {
                const instance = limited({ liveReadsPerUser: 2 });
                const streams = [
                    new SseStream(await open(instance, user("u1"))),
                    new SseStream(await open(instance, user("u1"))),
                ];
                await Promise.all(streams.map(stream => stream.nextSnapshot()));

                const rejected = await open(instance, user("u1"));
                expect(rejected.status).toBe(429);

                // others are not affected: another user, the same id in another tenant, no id
                for (const [caller, tenant] of [
                    [user("u2"), tenantId],
                    [user("u1"), otherTenantId],
                    [user(), tenantId],
                    [user(), tenantId],
                    [user(), tenantId],
                ] as const) {
                    const response = await open(instance, caller, undefined, tenant);
                    expect(response.status).toBe(200);
                    streams.push(new SseStream(response));
                }

                await streams[0]!.close();
                await vi.waitFor(async () => {
                    const response = await open(instance, user("u1"));
                    expect(response.status).toBe(200);
                    streams.push(new SseStream(response));
                });
                await Promise.all(streams.slice(1).map(stream => stream.close()));
            });

            it("does not count a client which left before the read has started", async () => {
                const instance = limited({ liveReadsPerUser: 1 });
                const url = subscriptionUrl("http://localhost/sub", {
                    kind: "all",
                    projectionName: "subItems",
                });
                const abort = new AbortController();
                await instance.handleSubscription(new Request(url, { signal: abort.signal }), {
                    resolveContext: () => {
                        abort.abort();
                        return { tenantId, caller: user("u4") };
                    },
                });

                await vi.waitFor(async () => {
                    const response = await open(instance, user("u4"));
                    expect(response.status).toBe(200);
                    await response.body?.cancel();
                });
            });

            it("does not count reads which have failed", async () => {
                const instance = limited({ liveReadsPerUser: 1 });

                for (let i = 0; i < 3; i++) {
                    const response = await open(instance, { ...user("u3"), scopes: [] });
                    expect(response.status).toBe(200);
                    const stream = new SseStream(response);
                    expect((await stream.next())?.event).toBe(FAILURE_EVENT);
                    expect(await stream.next()).toBeNull();
                }
            });

            it.each(["liveReadRows", "liveReadsPerUser"])("rejects an invalid %s", async key => {
                for (const value of [0, 1.5, Number.NaN]) {
                    await expect(open(limited({ [key]: value }), root)).rejects.toThrow(
                        `\`limits.${key}\` has to be a positive integer`
                    );
                }
            });
        });

        it("takes the tenant and the caller from the JWT by default", async () => {
            vi.stubEnv("SEQUENTIAL_JWT_SECRET", "a-secret-which-is-long-enough-for-hs256");
            await addItem("i1");
            await addItem("i2", 1, otherTenantId);
            await addItem("i3", 1, otherTenantId);
            const jwt = new SignJWT({ tenantId: otherTenantId, scopes: ["sub:read"] })
                .setProtectedHeader({ alg: "HS256" })
                .setExpirationTime("5m")
                .sign(new TextEncoder().encode("a-secret-which-is-long-enough-for-hs256"));
            const url = subscriptionUrl("http://localhost/sub", {
                kind: "all",
                projectionName: "subItems",
            });

            const requests: HeadersInit[] = [
                { authorization: `Bearer ${await jwt}` },
                { cookie: `sequential-token=${await jwt}` },
            ];
            for (const headers of requests) {
                const stream = new SseStream(
                    await sq.handleSubscription(new Request(url, { headers }))
                );
                expect(await stream.nextSnapshot()).toHaveLength(2);
                await stream.close();
            }

            vi.unstubAllEnvs();
            vi.stubEnv("REDIS_URL", "redis://localhost:6379");
        });

        it("closes the subscription when the context expires", async () => {
            const response = await sq.handleSubscription(
                new Request(
                    subscriptionUrl("http://localhost/sub", {
                        kind: "all",
                        projectionName: "subItems",
                    })
                ),
                {
                    resolveContext: () => ({
                        tenantId,
                        caller: root,
                        expiresAt: new Date(Date.now() + 500),
                    }),
                }
            );
            const stream = new SseStream(response);

            expect(await stream.nextSnapshot()).toEqual([]);
            expect(await stream.next()).toBeNull();
        });

        it("closes the subscription when the JWT expires", async () => {
            vi.stubEnv("SEQUENTIAL_JWT_SECRET", "a-secret-which-is-long-enough-for-hs256");
            const jwt = await new SignJWT({ tenantId, scopes: ["sub:read"] })
                .setProtectedHeader({ alg: "HS256" })
                .setExpirationTime(Math.floor(Date.now() / 1000) + 2)
                .sign(new TextEncoder().encode("a-secret-which-is-long-enough-for-hs256"));

            const stream = new SseStream(
                await sq.handleSubscription(
                    new Request(
                        subscriptionUrl("http://localhost/sub", {
                            kind: "all",
                            projectionName: "subItems",
                        }),
                        { headers: { authorization: `Bearer ${jwt}` } }
                    )
                )
            );

            expect(await stream.nextSnapshot()).toEqual([]);
            expect(await stream.next()).toBeNull();
        });

        it("does not close a subscription whose token is valid for longer than a timer can wait", async () => {
            const response = await sq.handleSubscription(
                new Request(
                    subscriptionUrl("http://localhost/sub", {
                        kind: "all",
                        projectionName: "subItems",
                    })
                ),
                {
                    resolveContext: () => ({
                        tenantId,
                        caller: root,
                        expiresAt: new Date(Date.now() + 100 * 24 * 3600 * 1000),
                    }),
                }
            );
            const stream = new SseStream(response);

            expect(await stream.nextSnapshot()).toEqual([]);
            await new Promise(resolve => setTimeout(resolve, 300));
            await addItem("i1");
            expect(await stream.nextSnapshot()).toHaveLength(1);

            await stream.close();
        });

        it("stops when the client leaves", async () => {
            const abort = new AbortController();
            const stream = await connect(
                { kind: "all", projectionName: "subItems" },
                root,
                tenantId,
                abort.signal
            );
            await stream.nextSnapshot();

            abort.abort();
            await stream.close();
            // a change after leaving must not break anything, the subscription is gone
            await addItem("i1");
        });

        it("rejects invalid requests", async () => {
            const respond = (query: string) =>
                sq.handleSubscription(new Request(`http://localhost/sub${query}`), {
                    resolveContext: () => ({ tenantId, caller: root }),
                });
            const withRequest = (request: unknown) =>
                respond(`?request=${encodeURIComponent(JSON.stringify(request))}`);

            for (const response of [
                await respond(""),
                await respond("?request=%7Bnot-json"),
                await withRequest([]),
                await withRequest({ kind: "all" }),
                await withRequest({ kind: "other", projectionName: "subItems" }),
                await withRequest({ kind: "byId", projectionName: "subItems" }),
                await withRequest({ kind: "events", projectionName: "subOwners" }),
                await withRequest({ kind: "events", projectionName: "subOwners", id: 1 }),
                await withRequest({
                    kind: "events",
                    projectionName: "subOwners",
                    id: "o1",
                    params: 1,
                }),
                await withRequest({ kind: "all", projectionName: "subItems", params: 1 }),
                await withRequest({ kind: "all", projectionName: "unknown" }),
                await withRequest({ kind: "queryAll" }),
                await withRequest({ kind: "queryAll", queryName: "unknown" }),
                await withRequest({ kind: "queryAll", queryName: "subItemsAbove", params: [] }),
                await withRequest({ kind: "queryPaginated" }),
                await withRequest({ kind: "queryPaginated", queryName: "unknown" }),
                await withRequest({
                    kind: "queryPaginated",
                    queryName: "subItemsAbove",
                    pagination: 1,
                }),
            ]) {
                expect(response.status).toBe(400);
            }
        });

        it("does not read anything if the context cannot be resolved", async () => {
            await expect(
                sq.handleSubscription(
                    new Request(
                        subscriptionUrl("http://localhost/sub", {
                            kind: "all",
                            projectionName: "subItems",
                        })
                    ),
                    {
                        resolveContext: () => {
                            throw new Error("broken");
                        },
                    }
                )
            ).rejects.toThrow("broken");
        });
    });

    describe("client", () => {
        /** an EventSource which talks to the handler directly */
        class HandlerEventSource extends EventTarget {
            static instances: HandlerEventSource[] = [];
            readonly CLOSED = 2;
            readyState = 0;
            private abort = new AbortController();

            constructor(url: string) {
                super();
                HandlerEventSource.instances.push(this);
                void this.run(url);
            }

            private async run(url: string) {
                const response = await sq.handleSubscription(
                    new Request(`http://localhost${url}`, { signal: this.abort.signal }),
                    { resolveContext: () => ({ tenantId, caller: root }) }
                );

                if (!response.ok) {
                    this.readyState = this.CLOSED;
                    this.dispatchEvent(new Event("error"));
                    return;
                }

                const stream = new SseStream(response);
                for (let message = await stream.next(); message; message = await stream.next()) {
                    if (this.readyState !== this.CLOSED) {
                        this.dispatchEvent(
                            new MessageEvent(message.event, { data: JSON.stringify(message.data) })
                        );
                    }
                }
            }

            close() {
                this.readyState = this.CLOSED;
                this.abort.abort();
            }
        }

        const open = (request: ReadRequest) => {
            const snapshots: unknown[] = [];
            const failures: Error[] = [];
            const close = openSubscription(
                "/sub",
                request,
                { onSnapshot: data => snapshots.push(data), onFailure: e => failures.push(e) },
                HandlerEventSource as unknown as EventSourceConstructor
            );
            return { snapshots, failures, close };
        };

        it("receives the snapshots of the server", async () => {
            await addItem("i1", 1);
            const { snapshots, close } = open({
                kind: "byId",
                projectionName: "subItems",
                id: "i1",
            });

            await vi.waitFor(() => expect(snapshots).toHaveLength(1));
            await addItem("i1", 2);
            await vi.waitFor(() => expect(snapshots).toHaveLength(2));
            expect(snapshots).toEqual([
                { id: "i1", rank: 1, owner: "o1" },
                { id: "i1", rank: 2, owner: "o1" },
            ]);

            close();
        });

        it("reports a failure of the subscription", async () => {
            const { failures, close } = open({
                kind: "all",
                projectionName: "subItems",
                params: { filter: { notIndexed: 1 } },
            });
            const error = vi.spyOn(console, "error").mockImplementation(() => {});

            await vi.waitFor(() => expect(failures).toHaveLength(1));
            expect(failures[0]!.message).toBe("the subscription failed");

            error.mockRestore();
            close();
        });

        it("reports a request which the server rejected", async () => {
            const { failures, close } = open({ kind: "all", projectionName: "unknown" });

            await vi.waitFor(() => expect(failures).toHaveLength(1));
            expect(failures[0]!.message).toContain("rejected");

            close();
        });

        it("receives nothing after closing", async () => {
            const { snapshots, close } = open({ kind: "all", projectionName: "subItems" });
            await vi.waitFor(() => expect(snapshots).toHaveLength(1));

            close();
            await addItem("i1");
            await new Promise(resolve => setTimeout(resolve, 200));

            expect(snapshots).toHaveLength(1);
        });
    });
});
