import { afterAll, beforeAll, beforeEach, describe, expect, expectTypeOf, it } from "vitest";
import { defineEvent, defineProjection, defineQuery, newSequential } from "@/index";
import { migrate } from "@/sequential/db/migration";
import { runInTransaction } from "@/sequential/db/postgres";
import { createDataTables } from "@/sequential/deploy/dataTables";
import { ensureTenant } from "@/sequential/events/tenant";
import { encodeCursor, type SortColumn } from "@/sequential/keyset";
import { PermissionError } from "@/sequential/permissions";
import type { Query } from "@/sequential/types";

const root = { superuser: true } as const;
const reader = { scopes: ["query:read"] };
const tenantId = "test-query";

const itemAdded = defineEvent({
    name: "QueryItemAdded",
    payloadFields: { itemId: "ID", title: "String", rank: "Int", note: "String|Null" },
});

const items = defineProjection([itemAdded], {
    name: "queryItems",
    dataTableName: "query_items",
    fields: { title: "String", rank: "Int", note: "String|Null" },
    upsert: { QueryItemAdded: "itemId" },
    // the query does not need it, it has its own permissions
    permissions: { read: ["items:read"] },
    logic: event => ({
        title: event.payloadFields.title,
        rank: Number(event.payloadFields.rank),
        note: event.payloadFields.note,
    }),
});

const itemsAbove = defineQuery([items], {
    name: "itemsAbove",
    projections: ["queryItems"],
    // $minRank is used twice
    sql: "SELECT id, title, rank FROM query_items WHERE rank > $minRank AND rank > $minRank - 1 ORDER BY rank, id;",
    params: { minRank: "Int" },
    result: { id: "ID", title: "String", rank: "Int" },
    permissions: { read: ["query:read"] },
});

// the order is not the one of the sql, but the one of the sort, which is what the cursors use
const byRank = defineQuery([items], {
    name: "byRank",
    projections: ["queryItems"],
    sql: "SELECT id, rank FROM query_items;",
    result: { id: "ID", rank: "Int" },
    sort: [{ field: "rank", direction: "desc" }, { field: "id" }],
    permissions: { read: ["query:read"] },
});

// sorted by a column which can be null
const byNote = defineQuery([items], {
    name: "byNote",
    projections: ["queryItems"],
    sql: "SELECT id, note FROM query_items",
    result: { id: "ID", note: "String|Null" },
    sort: [{ field: "note" }, { field: "id" }],
});

const search = defineQuery([items], {
    name: "search",
    projections: ["queryItems"],
    sql: "SELECT title, note FROM query_items WHERE $title::text IS NULL OR title = $title::text ORDER BY title;",
    params: { title: "String|Null" },
    result: { title: "String", note: "String|Null" },
    permissions: { read: ["query:read"] },
});

const itemCount = defineQuery([items], {
    name: "itemCount",
    projections: ["queryItems"],
    sql: 'SELECT COUNT(*) AS "count" FROM query_items;',
    result: { count: "Int" },
    permissions: { read: ["query:read"] },
});

const untyped = defineQuery([items], {
    name: "untyped",
    projections: ["queryItems"],
    sql: "SELECT id, rank FROM query_items ORDER BY id;",
});

// only the rows whose rank is one of the claim "ranks", whatever the sql selects
const ownItems = defineQuery([items], {
    name: "ownItems",
    projections: ["queryItems"],
    sql: "SELECT id, title, rank FROM query_items;",
    result: { id: "ID", title: "String", rank: "Int" },
    sort: [{ field: "id" }],
    permissions: { read: ["query:read"], restrict: [{ claim: "org.ranks", matchesField: "rank" }] },
});

// with params, and two restrictions of which both have to match
const ownItemsAbove = defineQuery([items], {
    name: "ownItemsAbove",
    projections: ["queryItems"],
    sql: "SELECT id, rank FROM query_items WHERE rank > $minRank ORDER BY id",
    params: { minRank: "Int" },
    result: { id: "ID", rank: "Int" },
    permissions: {
        read: ["query:read"],
        restrict: [
            { claim: "ranks", matchesField: "rank" },
            { claim: "ids", matchesField: "id" },
        ],
    },
});

const sq = newSequential(
    [itemAdded],
    [items],
    [itemsAbove, byRank, byNote, search, itemCount, untyped, ownItems, ownItemsAbove]
);

// what the types do not let through, but a project can still pass
const sql = (text: string, other: object = {}) =>
    ({ name: text, projections: ["queryItems"], sql: text, ...other }) as unknown as Query;
const unsafe = newSequential(
    [itemAdded],
    [items],
    [
        sql("WITH deleted AS (DELETE FROM query_items RETURNING id) SELECT id FROM deleted;"),
        sql("SELECT id FROM query_items;", { result: { id: "ID", title: "String" } }),
        sql("SELECT note FROM query_items;", { result: { note: "String" } }),
        sql("SELECT pg_sleep(30);"),
    ]
);
const [writes, missingColumn, nullColumn, slow] = [
    "WITH deleted AS (DELETE FROM query_items RETURNING id) SELECT id FROM deleted;",
    "SELECT id FROM query_items;",
    "SELECT note FROM query_items;",
    "SELECT pg_sleep(30);",
];

const add = (itemId: string, rank: number, title = itemId, note: string | null = null) =>
    ({ name: "QueryItemAdded", payloadFields: { itemId, title, rank, note } }) as const;

async function cleanUp() {
    await runInTransaction("sequential", async db => {
        await db.query("DELETE FROM projection_deployment_done WHERE tenant_id = $1;", [tenantId]);
        await db.query("DELETE FROM tenant WHERE id = $1;", [tenantId]);
    });
}

describe("queries", () => {
    beforeAll(migrate);
    afterAll(cleanUp);

    beforeEach(async () => {
        await cleanUp();
        await ensureTenant(tenantId);
        await runInTransaction(`s_${tenantId}`, db =>
            db.query("DROP TABLE IF EXISTS query_items, event, projection_progress;")
        );
        await runInTransaction("sequential", async db => {
            await createDataTables(db, { events: [itemAdded], projections: [items] });
            await db.query(
                "INSERT INTO projection_deployment_done (data_table_name, tenant_id) VALUES ('query_items', $1);",
                [tenantId]
            );
        });

        await sq.publishEvent(tenantId, root, add("i1", 1, "Apple", "red"));
        await sq.publishEvent(tenantId, root, add("i2", 2, "Banana"));
        await sq.publishEvent(tenantId, root, add("i3", 3, "Cherry", "red"));
    });

    describe("rows", () => {
        it("are the declared columns with the declared types", async () => {
            expect(
                await sq.queryAll(tenantId, reader, "itemsAbove", { params: { minRank: 1 } })
            ).toEqual([
                { id: "i2", title: "Banana", rank: 2 },
                { id: "i3", title: "Cherry", rank: 3 },
            ]);
            // COUNT is a BIGINT, which pg returns as string
            expect(await sq.queryAll(tenantId, reader, "itemCount")).toEqual([{ count: 3 }]);
        });

        it("are not typed without declared columns, then they are what pg returns", async () => {
            expect((await sq.queryAll(tenantId, root, "untyped")).slice(0, 1)).toEqual([
                { id: "i1", rank: "1" },
            ]);
        });

        it("are only the declared columns, null where the type allows it", async () => {
            expect(
                await sq.queryAll(tenantId, reader, "search", { params: { title: null } })
            ).toEqual([
                { title: "Apple", note: "red" },
                { title: "Banana", note: null },
                { title: "Cherry", note: "red" },
            ]);
        });

        it("has the types of the query", () => {
            // only checked by the compiler
            const types = async () => {
                const rows = await sq.queryAll(tenantId, root, "itemsAbove", {
                    params: { minRank: 1 },
                });
                expectTypeOf(rows).toEqualTypeOf<{ id: string; title: string; rank: number }[]>();

                expectTypeOf(await sq.queryAll(tenantId, root, "untyped")).toEqualTypeOf<
                    Record<string, unknown>[]
                >();
                expectTypeOf(
                    await sq.queryAll(tenantId, root, "search", { params: {} })
                ).toEqualTypeOf<{ title: string; note: string | null }[]>();

                // @ts-expect-error params are needed
                await sq.queryAll(tenantId, root, "itemsAbove");
                // @ts-expect-error the params are in the options
                await sq.queryAll(tenantId, root, "itemsAbove", { minRank: 1 });
                // @ts-expect-error wrong type of a param
                await sq.queryAll(tenantId, root, "itemsAbove", { params: { minRank: "1" } });
                await sq.queryAll(tenantId, root, "itemsAbove", {
                    // @ts-expect-error unknown param
                    params: { minRank: 1, other: 1 },
                });
                // @ts-expect-error no params
                await sq.queryAll(tenantId, root, "itemCount", { params: {} });
                // @ts-expect-error unknown query
                await sq.queryAll(tenantId, root, "unknown");
            };

            expect(types).toBeTypeOf("function");
        });
    });

    describe("params", () => {
        it("are values, never sql", async () => {
            await sq.publishEvent(tenantId, root, add("i4", 4, "'; DROP TABLE query_items; --"));

            expect(
                await sq.queryAll(tenantId, reader, "search", {
                    params: { title: "'; DROP TABLE query_items; --" },
                })
            ).toEqual([{ title: "'; DROP TABLE query_items; --", note: null }]);
            expect(await sq.queryAll(tenantId, reader, "itemCount")).toEqual([{ count: 4 }]);
        });

        it("are null if they are missing and nullable", async () => {
            expect(await sq.queryAll(tenantId, reader, "search", { params: {} })).toHaveLength(3);
            expect(
                await sq.queryAll(tenantId, reader, "search", { params: { title: "Banana" } })
            ).toEqual([{ title: "Banana", note: null }]);
        });

        it("are rejected if they are missing, unknown or of another type", async () => {
            const query = (params?: object) =>
                (sq.queryAll as unknown as (...args: unknown[]) => Promise<unknown>)(
                    tenantId,
                    root,
                    "itemsAbove",
                    params === undefined ? undefined : { params }
                );

            await expect(query()).rejects.toThrow("needs the param 'minRank'");
            await expect(query({ minRank: null })).rejects.toThrow("needs the param 'minRank'");
            await expect(query({ minRank: 1, other: 1 })).rejects.toThrow("no param 'other'");
            await expect(query({ minRank: "1" })).rejects.toThrow("minRank' of query");
            await expect(query({ minRank: 1.5 })).rejects.toThrow("is no Int");
            await expect(query({ minRank: Number.NaN })).rejects.toThrow("is no Int");
        });
    });

    describe("permissions", () => {
        it("let callers with a scope of the query run it, whatever the projection allows", async () => {
            // the projection needs "items:read", which the caller does not have
            await expect(sq.getAll(tenantId, reader, "queryItems")).rejects.toThrow(
                PermissionError
            );
            expect(await sq.queryAll(tenantId, reader, "itemCount")).toEqual([{ count: 3 }]);
        });

        it("reject other callers, and everyone but superusers if there are none", async () => {
            await expect(sq.queryAll(tenantId, { scopes: [] }, "itemCount")).rejects.toThrow(
                new PermissionError("not allowed to run query 'itemCount'")
            );
            await expect(
                sq.queryAll(tenantId, { scopes: ["items:read"] }, "itemCount")
            ).rejects.toThrow(PermissionError);
            await expect(sq.queryAll(tenantId, reader, "untyped")).rejects.toThrow(PermissionError);

            expect(await sq.queryAll(tenantId, root, "untyped")).toHaveLength(3);
        });

        it("are checked before anything is run", async () => {
            await expect(
                (sq.queryAll as unknown as (...args: unknown[]) => Promise<unknown>)(
                    tenantId,
                    { scopes: [] },
                    "itemsAbove",
                    { params: { wrong: true } }
                )
            ).rejects.toThrow(PermissionError);
        });
    });

    describe("pages", () => {
        const page = (pagination?: object, name = "itemsAbove") =>
            (sq.queryPaginated as unknown as (...args: unknown[]) => Promise<any>)(
                tenantId,
                root,
                name,
                { params: { minRank: 0 }, pagination }
            );
        const ids = (result: { data: { id: string }[] }) => result.data.map(row => row.id);

        it("have the rows of the page and where it is among the others", async () => {
            const first = await page({ perPage: 2 });
            expect(first.data).toEqual([
                { id: "i1", title: "Apple", rank: 1 },
                { id: "i2", title: "Banana", rank: 2 },
            ]);
            expect(first.pagination).toEqual({
                page: 1,
                perPage: 2,
                offset: 0,
                total: 3,
                nextPage: 2,
                previousPage: null,
                nextCursor: null,
                previousCursor: null,
            });

            const second = await page({ perPage: 2, page: 2 });
            expect(ids(second)).toEqual(["i3"]);
            expect(second.pagination).toEqual({
                page: 2,
                perPage: 2,
                offset: 2,
                total: 3,
                nextPage: null,
                previousPage: 1,
                nextCursor: null,
                previousCursor: null,
            });
        });

        it("know the total behind the last page, and without rows", async () => {
            expect(await page({ perPage: 2, page: 5 })).toEqual({
                data: [],
                pagination: {
                    page: 5,
                    perPage: 2,
                    offset: 8,
                    total: 3,
                    nextPage: null,
                    previousPage: 4,
                    nextCursor: null,
                    previousCursor: null,
                },
            });

            const none = await sq.queryPaginated(tenantId, root, "itemsAbove", {
                params: { minRank: 99 },
            });
            expect(none).toEqual({
                data: [],
                pagination: {
                    page: 1,
                    perPage: 1000,
                    offset: 0,
                    total: 0,
                    nextPage: null,
                    previousPage: null,
                    nextCursor: null,
                    previousCursor: null,
                },
            });
        });

        it("are the first 1000 rows by default, and without the total in the rows", async () => {
            const result = await sq.queryPaginated(tenantId, root, "untyped");

            expect(result.data).toEqual([
                { id: "i1", rank: "1" },
                { id: "i2", rank: "2" },
                { id: "i3", rank: "3" },
            ]);
            expect(result.pagination).toMatchObject({ page: 1, perPage: 1000, total: 3 });
        });

        it("reject invalid pagination", async () => {
            await expect(page({ page: 0 })).rejects.toThrow("invalid page '0'");
            await expect(page({ perPage: 1.5 })).rejects.toThrow("invalid perPage '1.5'");
            await expect(page({ perPage: 1001 })).rejects.toThrow("use at most 1000");
            await expect(page({ other: 1 })).rejects.toThrow("no option 'other'");
            await expect(page({ page: 2, after: "x" })).rejects.toThrow("only one of");
            await expect(page({ after: 1 })).rejects.toThrow("has to be a string");
            await expect(page("1" as unknown as object)).rejects.toThrow("has to be an object");
        });

        it("count and paginate the rows which the claims allow", async () => {
            const own = (claims: object, pagination?: object) =>
                (sq.queryPaginated as unknown as (...args: unknown[]) => Promise<any>)(
                    tenantId,
                    { ...reader, claims },
                    "ownItems",
                    { pagination }
                );

            // i2 is not theirs: it is neither counted nor does it use up a place on a page
            const first = await own({ org: { ranks: [1, 3] } }, { perPage: 1 });
            expect(ids(first)).toEqual(["i1"]);
            expect(first.pagination).toMatchObject({ total: 2, nextPage: 2 });

            const second = await own({ org: { ranks: [1, 3] } }, { perPage: 1, page: 2 });
            expect(ids(second)).toEqual(["i3"]);
            expect(second.pagination).toMatchObject({ total: 2, nextPage: null });

            expect((await own({})).pagination.total).toBe(0);
            expect((await own({ org: { ranks: [1, 3] } }, { page: 9 })).pagination.total).toBe(2);
        });

        it("check the permissions", async () => {
            await expect(sq.queryPaginated(tenantId, { scopes: [] }, "itemCount")).rejects.toThrow(
                PermissionError
            );
        });

        it("are possible in a command, and have the types of the query", async () => {
            const result = await sq.command(
                tenantId,
                root,
                async ({ publishEvent, queryPaginated }) => {
                    await publishEvent(add("i9", 9));
                    return await queryPaginated("itemsAbove", {
                        params: { minRank: 8 },
                        pagination: { perPage: 1 },
                    });
                }
            );
            expect(result.data).toEqual([{ id: "i9", title: "i9", rank: 9 }]);

            // only checked by the compiler
            const types = async () => {
                const typed = await sq.queryPaginated(tenantId, root, "itemsAbove", {
                    params: { minRank: 1 },
                    pagination: { page: 2, perPage: 5 },
                });
                expectTypeOf(typed.data).toEqualTypeOf<
                    { id: string; title: string; rank: number }[]
                >();
                expectTypeOf(typed.pagination.nextPage).toEqualTypeOf<number | null>();

                await sq.queryPaginated(tenantId, root, "itemCount", { pagination: { page: 1 } });
                // @ts-expect-error params are needed
                await sq.queryPaginated(tenantId, root, "itemsAbove", { pagination: {} });
                // @ts-expect-error only for the pagination
                await sq.queryPaginated(tenantId, root, "itemCount", { pagination: { sort: [] } });
            };
            expect(types).toBeTypeOf("function");
        });
    });

    describe("cursors", () => {
        const read = (name: string, pagination: object, caller: object = root) =>
            (sq.queryPaginated as unknown as (...args: unknown[]) => Promise<any>)(
                tenantId,
                caller,
                name,
                { pagination }
            );
        const ids = (result: { data: { id: string }[] }) => result.data.map(row => row.id);

        beforeEach(async () => {
            for (const [id, rank] of [
                ["i4", 4],
                ["i5", 5],
                ["i6", 6],
            ] as const) {
                await sq.publishEvent(tenantId, root, add(id, rank));
            }
        });

        it("are of the sort of the query, not of the order of its sql", async () => {
            const first = await read("byRank", { perPage: 4 });

            expect(ids(first)).toEqual(["i6", "i5", "i4", "i3"]);
            expect(first.pagination).toMatchObject({ total: 6, nextPage: 2, previousCursor: null });
            expect(ids({ data: await sq.queryAll(tenantId, root, "byRank") })).toEqual([
                "i6",
                "i5",
                "i4",
                "i3",
                "i2",
                "i1",
            ]);
        });

        it("lead to the next and the previous pages", async () => {
            const first = await read("byRank", { perPage: 2 });
            expect(first.pagination.previousCursor).toBeNull();

            const second = await read("byRank", { perPage: 2, after: first.pagination.nextCursor });
            expect(ids(second)).toEqual(["i4", "i3"]);
            expect(second.pagination).toMatchObject({
                page: 2,
                offset: 2,
                total: 6,
                nextPage: 3,
                previousPage: 1,
            });

            const third = await read("byRank", { perPage: 2, after: second.pagination.nextCursor });
            expect(ids(third)).toEqual(["i2", "i1"]);
            expect(third.pagination).toMatchObject({ page: 3, offset: 4, nextCursor: null });

            const back = await read("byRank", {
                perPage: 2,
                before: third.pagination.previousCursor,
            });
            expect(ids(back)).toEqual(["i4", "i3"]);
            expect(back.pagination).toMatchObject({ page: 2, offset: 2 });

            const start = await read("byRank", {
                perPage: 2,
                before: back.pagination.previousCursor,
            });
            expect(ids(start)).toEqual(["i6", "i5"]);
            expect(start.pagination).toMatchObject({ page: 1, offset: 0, previousCursor: null });
        });

        it("are not moved by rows which come before them", async () => {
            const first = await read("byRank", { perPage: 2 });
            // ranks 100 and 0 are before and after the page, neither is behind the cursor
            await sq.publishEvent(tenantId, root, add("i7", 100));
            await sq.publishEvent(tenantId, root, add("i0", 0));

            const next = await read("byRank", { perPage: 2, after: first.pagination.nextCursor });

            expect(ids(next)).toEqual(["i4", "i3"]);
            expect(next.pagination).toMatchObject({ total: 8, offset: 3 });
        });

        it("start at the first page if there is not a whole one before them", async () => {
            const second = await read("byRank", { perPage: 2, page: 2 });
            const start = await read("byRank", {
                perPage: 5,
                before: second.pagination.previousCursor,
            });
            const short = await read("byRank", {
                perPage: 3,
                before: second.pagination.nextCursor,
            });

            expect(ids(start)).toEqual(["i6", "i5", "i4", "i3", "i2"]);
            expect(start.pagination).toMatchObject({ offset: 0, previousCursor: null });
            // a whole page before the cursor of i3 exists, which is not the first page of the query
            expect(ids(short)).toEqual(["i6", "i5", "i4"]);
        });

        it("get back from behind the last row", async () => {
            // the cursor of the last row, i1 of rank 1
            const columns: SortColumn[] = [
                { field: "rank", direction: "desc", nullable: false },
                { field: "id", direction: "asc", nullable: false },
            ];
            const none = await read("byRank", {
                perPage: 2,
                after: encodeCursor("query:byRank", columns, { values: ["1", "i1"] }),
            });
            expect(none.data).toEqual([]);
            expect(none.pagination).toMatchObject({ total: 6, offset: 6, nextCursor: null });

            // the way back includes the row of the cursor
            expect(
                ids(await read("byRank", { perPage: 2, before: none.pagination.previousCursor }))
            ).toEqual(["i2", "i1"]);
        });

        it("work with columns which can be null, which are last", async () => {
            await sq.publishEvent(tenantId, root, add("i7", 7, "i7", "blue"));
            const seen: string[] = [];
            let after: string | null | undefined;

            do {
                const result = await read("byNote", { perPage: 2, after });
                seen.push(...ids(result));
                after = result.pagination.nextCursor;
            } while (after);

            // blue, then red, then the ones without
            expect(seen).toEqual(["i7", "i1", "i3", "i2", "i4", "i5", "i6"]);

            const last = await read("byNote", { perPage: 2, page: 4 });
            expect(ids(last)).toEqual(["i6"]);
            const back = await read("byNote", {
                perPage: 2,
                before: last.pagination.previousCursor,
            });
            expect(ids(back)).toEqual(["i4", "i5"]);
        });

        it("only show what the claims allow", async () => {
            const caller = { ...reader, claims: { org: { ranks: [1, 3, 5, 6] } } };
            const first = await read("ownItems", { perPage: 2 }, caller);
            expect(ids(first)).toEqual(["i1", "i3"]);
            expect(first.pagination).toMatchObject({ total: 4, nextPage: 2 });

            const second = await read(
                "ownItems",
                { perPage: 2, after: first.pagination.nextCursor },
                caller
            );
            expect(ids(second)).toEqual(["i5", "i6"]);
            expect(second.pagination).toMatchObject({ total: 4, offset: 2, nextCursor: null });

            const back = await read(
                "ownItems",
                { perPage: 2, before: second.pagination.previousCursor },
                caller
            );
            expect(ids(back)).toEqual(["i1", "i3"]);

            // a cursor does not make rows visible
            const other = { ...reader, claims: { org: { ranks: [6] } } };
            const onlyOne = await read(
                "ownItems",
                { perPage: 2, after: first.pagination.nextCursor },
                other
            );
            expect(ids(onlyOne)).toEqual(["i6"]);
            expect(onlyOne.pagination.total).toBe(1);
        });

        it("are rejected if they are invalid, of another query, or without a sort", async () => {
            const { nextCursor } = (await read("byRank", { perPage: 1 })).pagination;

            await expect(read("byRank", { after: "nonsense" })).rejects.toThrow("invalid cursor");
            await expect(read("ownItems", { after: nextCursor })).rejects.toThrow(
                "belongs to another"
            );
            await expect(read("byNote", { after: nextCursor })).rejects.toThrow(
                "belongs to another"
            );
            await expect(read("itemCount", { after: nextCursor }, root)).rejects.toThrow(
                "query 'itemCount' has no sort, which cursors need"
            );
        });
    });

    describe("restrictions", () => {
        const withClaims = (claims: Record<string, unknown>) => ({ ...reader, claims });
        const ownIds = async (caller: Parameters<typeof sq.queryAll>[1]) =>
            (await sq.queryAll(tenantId, caller, "ownItems")).map(row => row.id);

        it("limit the rows to the ones which match the claims", async () => {
            expect(await ownIds(withClaims({ org: { ranks: [1, 3] } }))).toEqual(["i1", "i3"]);
            // a single value is a list of one
            expect(await ownIds(withClaims({ org: { ranks: 2 } }))).toEqual(["i2"]);
        });

        it("match nothing without a claim, or without values of the type of the column", async () => {
            expect(await ownIds(reader)).toEqual([]);
            expect(await ownIds(withClaims({ org: { ranks: [] } }))).toEqual([]);
            expect(await ownIds(withClaims({ org: { ranks: ["1"] } }))).toEqual([]);
            expect(await ownIds(withClaims({ org: "1" }))).toEqual([]);
            // values of another type are ignored
            expect(await ownIds(withClaims({ org: { ranks: ["1", 2] } }))).toEqual(["i2"]);
        });

        it("do not apply to superusers", async () => {
            expect(await ownIds(root)).toEqual(["i1", "i2", "i3"]);
        });

        it("all have to match, together with params", async () => {
            const run = (claims: Record<string, unknown>, minRank: number) =>
                sq.queryAll(tenantId, withClaims(claims), "ownItemsAbove", {
                    params: { minRank },
                });

            expect(await run({ ranks: [1, 2, 3], ids: ["i2", "i3", "i4"] }, 0)).toEqual([
                { id: "i2", rank: 2 },
                { id: "i3", rank: 3 },
            ]);
            expect(await run({ ranks: [1, 2, 3], ids: ["i2", "i3"] }, 2)).toEqual([
                { id: "i3", rank: 3 },
            ]);
            expect(await run({ ranks: [1, 2, 3] }, 0)).toEqual([]);
        });

        it("apply in a command, too", async () => {
            const ids = await sq.command(
                tenantId,
                withClaims({ org: { ranks: [3] } }),
                async scope => (await scope.queryAll("ownItems")).map(row => row.id)
            );

            expect(ids).toEqual(["i3"]);
        });
    });

    describe("execution", () => {
        const run = (name: string) =>
            (unsafe.queryAll as unknown as (...args: unknown[]) => Promise<unknown>)(
                tenantId,
                root,
                name
            );

        it("fails for an unknown query", async () => {
            await expect(run("nothing")).rejects.toThrow("unknown query 'nothing'");
        });

        it("is read-only", async () => {
            await expect(run(writes)).rejects.toThrow(/read-only transaction/);
            expect(await sq.queryAll(tenantId, root, "untyped")).toHaveLength(3);
        });

        it("fails if a declared column is missing, or null although it must not be", async () => {
            await expect(run(missingColumn)).rejects.toThrow("did not return the column 'title'");
            await expect(run(nullColumn)).rejects.toThrow("column 'note' of query");
        });

        it("is cancelled if it takes too long", { timeout: 30_000 }, async () => {
            await expect(run(slow)).rejects.toThrow(/statement timeout/);
            expect(await sq.queryAll(tenantId, root, "untyped")).toHaveLength(3);
        });
    });

    describe("in a command", () => {
        it("sees what was published before, and publishing is still possible afterwards", async () => {
            const rows = await sq.command(tenantId, root, async ({ publishEvent, queryAll }) => {
                await publishEvent(add("i9", 9));
                const rows = await queryAll("itemsAbove", { params: { minRank: 8 } });
                await publishEvent(add("i10", 10));
                return rows;
            });

            expect(rows).toEqual([{ id: "i9", title: "i9", rank: 9 }]);
            expect(await sq.queryAll(tenantId, root, "itemCount")).toEqual([{ count: 5 }]);
        });

        it("can go on after a query failed", async () => {
            await unsafe.command(tenantId, root, async ({ publishEvent, queryAll }) => {
                await expect(
                    (queryAll as unknown as (name: string) => Promise<unknown>)(writes)
                ).rejects.toThrow(/read-only transaction/);
                await publishEvent(add("i9", 9));
            });

            expect(await sq.queryAll(tenantId, root, "itemCount")).toEqual([{ count: 4 }]);
        });

        it("checks the permissions", async () => {
            await expect(
                sq.command(tenantId, { scopes: [] }, ({ queryAll }) => queryAll("itemCount"))
            ).rejects.toThrow(PermissionError);
        });
    });
});
