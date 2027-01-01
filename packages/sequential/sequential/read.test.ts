import { afterAll, afterEach, beforeAll, describe, expect, expectTypeOf, it } from "vitest";
import { defineEvent, defineProjection, newSequential } from "@/index";
import { entityLockName } from "@/sequential/applyProjections";
import { migrate } from "@/sequential/db/migration";
import { createDatabase, runInTransaction } from "@/sequential/db/postgres";
import { createDataTables } from "@/sequential/deploy/dataTables";
import { validateSchema } from "@/sequential/validate/schema";

const root = { superuser: true } as const;
const tenantId = "test_read";
const manyTenantId = "test_read_many";
const unknownTenantId = "test_read_unknown";

const changed = defineEvent({ name: "ReadChanged", payloadFields: { id: "ID" } });

const owners = defineProjection([changed], {
    name: "readOwners",
    dataTableName: "read_owners",
    fields: { fullName: "String" },
    upsert: { ReadChanged: "id" },
    logic: () => ({ fullName: "" }),
});

const items = defineProjection([changed], {
    name: "readItems",
    dataTableName: "read_items",
    fields: {
        title: "String",
        rank: "Int",
        score: "Float|Null",
        tags: { elementType: "String" },
        owner: { projection: "readOwners" },
        editor: { projection: "readOwners", nullable: true },
        coOwners: { elementType: { projection: "readOwners" } },
        note: "String",
    },
    index: ["title", "rank", "score", "tags", "owner"],
    upsert: { ReadChanged: "id" },
    logic: (_, current) => ({
        title: "",
        rank: 0,
        score: null,
        tags: [],
        // ids, and null for a nullable reference
        owner: current?.owner ?? "o1",
        editor: null,
        coOwners: ["o1"],
        note: "",
    }),
});

const sq = newSequential([changed], [owners, items], []);

const ids = (entries: { id: string }[]) => entries.map(entry => entry.id);

async function createTables(tenant: string) {
    await createDatabase(`s_${tenant}`);
    await runInTransaction(`s_${tenant}`, db =>
        db.query("DROP TABLE IF EXISTS read_items, read_owners;")
    );
    // the tenant is removed in the same transaction, so other tests never see it
    await runInTransaction("sequential", async db => {
        // left behind if a previous run was stopped before its cleanup
        await db.query("DELETE FROM tenant WHERE id = $1;", [tenant]);
        await db.query("INSERT INTO tenant (id) VALUES ($1);", [tenant]);
        await createDataTables(db, { events: [changed], projections: [owners, items] });
        await db.query("DELETE FROM tenant WHERE id = $1;", [tenant]);
    });
}

async function insertItems() {
    await runInTransaction(`s_${tenantId}`, async db => {
        await db.query("DELETE FROM read_items; DELETE FROM read_owners;");
        await db.query("INSERT INTO read_owners (id, fullName) VALUES ('o1', 'Ann');");
        // inserted out of order, so that the order of the results is not the one of the table
        await db.query(
            `INSERT INTO read_items (id, title, rank, score, tags, owner, coOwners, note, last_serial) VALUES
                ('i3', 'Cherry', 2, 1.5, '["red"]', 'o1', '["o1"]', '', 3),
                ('i1', 'Apple', 1, NULL, '["red","green"]', 'o1', '["o1"]', '', 1),
                ('i5', 'Elder', 3, 4.5, '[]', 'o1', '["o1"]', '', 5),
                ('i2', 'Banana', 2, 2.5, '["yellow"]', 'o1', '["o1"]', '', 2),
                ('i4', 'Date', 1, 3.5, '["brown"]', 'o1', '["o1"]', '', 4);`
        );
    });
}

beforeAll(async () => {
    await migrate();
    await createTables(tenantId);
    await createTables(manyTenantId);
    await insertItems();
});

// commands create the tenant
afterAll(async () => {
    await runInTransaction("sequential", db =>
        db.query("DELETE FROM tenant WHERE id = $1;", [tenantId])
    );
});

describe("getById", () => {
    it("returns the entry", async () => {
        expect(await sq.getById(tenantId, root, "readItems", "i2")).toEqual({
            id: "i2",
            title: "Banana",
            rank: 2,
            score: 2.5,
            tags: ["yellow"],
            owner: "o1",
            editor: null,
            coOwners: ["o1"],
            note: "",
        });
    });

    it("resolves includes and returns metadata", async () => {
        expect(
            await sq.getById(tenantId, root, "readItems", "i2", {
                include: "owner",
                metadata: "all",
            })
        ).toMatchObject({
            data: { owner: { data: { id: "o1", fullName: "Ann" } } },
            metadata: { lastSerial: 2 },
        });
    });

    it("locks the row in a command, but not the included ones", async () => {
        const isFree = (name: string) =>
            runInTransaction(`s_${tenantId}`, async db => {
                const result = await db.query(
                    "SELECT pg_try_advisory_xact_lock(hashtext($1)) AS free;",
                    [name]
                );
                return result.rows[0].free as boolean;
            });

        await sq.command(tenantId, root, async ({ getById }) => {
            const item = await getById("readItems", "i2", { include: "owner" });

            expect(item!.owner.fullName).toBe("Ann");
            expect(await isFree(entityLockName(items, "i2"))).toBe(false);
            expect(await isFree(entityLockName(owners, "o1"))).toBe(true);
        });
    });

    it("only locks in a command", async () => {
        await sq.command(tenantId, root, async ({ getById }) => {
            await getById("readItems", "i2");

            // would wait for the end of the command if it took the lock, too
            expect(await sq.getById(tenantId, root, "readItems", "i2")).toMatchObject({
                id: "i2",
            });
        });
    }, 10_000);

    it("returns null for a missing id, a filtered out entry and a new tenant", async () => {
        expect(await sq.getById(tenantId, root, "readItems", "nope")).toBeNull();
        expect(
            await sq.getById(tenantId, root, "readItems", "i2", { filter: { rank: { eq: 1 } } })
        ).toBeNull();
        expect(await sq.getById(unknownTenantId, root, "readItems", "i2")).toBeNull();
    });

    it("rejects unknown projections and invalid tenant ids", async () => {
        await expect(sq.getById(tenantId, root, "nope" as "readItems", "i1")).rejects.toThrow(
            "projection that does not exist 'nope'"
        );
        await expect(sq.getById("a?sslmode=require", root, "readItems", "i1")).rejects.toThrow(
            "invalid tenant id"
        );
    });
});

describe("a filter with a missing value", () => {
    // it would match every row, e.g. if the id of the user is unexpectedly undefined
    const incomplete: [string, object][] = [
        ["an undefined field", { filter: { title: undefined } }],
        ["a null field", { filter: { title: null } }],
        ["an undefined operator", { filter: { title: { eq: undefined } } }],
        ["an undefined operator next to another", { filter: { rank: { gt: 0, lt: undefined } } }],
        ["an undefined operator of an array", { filter: { tags: { contains: undefined } } }],
        ["an undefined operator of a reference", { filter: { owner: { eq: undefined } } }],
        ["an undefined field next to another", { filter: { rank: { gt: 0 }, title: undefined } }],
        // what is left of `{ eq: undefined }` in the JSON of a subscription
        ["a field without operators", { filter: { title: {} } }],
        ["an additional filter", { additionalFilters: [{ title: { eq: undefined } }] }],
        ["an undefined additional filter", { additionalFilters: [undefined] }],
    ];

    it.each(incomplete)("is rejected by every read: %s", async (_, params) => {
        const message = /filter.* (is undefined|is null|has no operator)/;

        // also for a tenant without data, so that it does not go unnoticed at first
        for (const tenant of [tenantId, unknownTenantId]) {
            await expect(sq.getAll(tenant, root, "readItems", params)).rejects.toThrow(message);
            await expect(sq.getPaginated(tenant, root, "readItems", params)).rejects.toThrow(
                message
            );
            await expect(sq.getById(tenant, root, "readItems", "i1", params)).rejects.toThrow(
                message
            );
        }
    });

    it("names the field and the operator", async () => {
        await expect(
            sq.getAll(tenantId, root, "readItems", {
                filter: { title: { eq: undefined as unknown as string } },
            })
        ).rejects.toThrow("'eq' of the filter field 'title' is undefined");
    });

    it("is not a read without any filter", async () => {
        for (const params of [{}, { filter: {} }, { filter: undefined, additionalFilters: [] }]) {
            expect(await sq.getAll(tenantId, root, "readItems", params as object)).toHaveLength(5);
        }
    });
});

describe("getPaginated", () => {
    const page = sq.getPaginated;

    it("returns all entries in the order of their ids by default", async () => {
        const result = await page(tenantId, root, "readItems");

        expect(ids(result.data)).toEqual(["i1", "i2", "i3", "i4", "i5"]);
        expect(result.pagination).toEqual({
            page: 1,
            perPage: 1000,
            offset: 0,
            total: 5,
            nextCursor: null,
            previousCursor: null,
        });
    });

    it("returns only the requested page and the total of all pages", async () => {
        const second = await page(tenantId, root, "readItems", {
            pagination: { page: 2, perPage: 2 },
        });
        expect(ids(second.data)).toEqual(["i3", "i4"]);
        expect(second.pagination).toMatchObject({ page: 2, perPage: 2, offset: 2, total: 5 });

        const beyond = await page(tenantId, root, "readItems", {
            pagination: { page: 4, perPage: 2 },
        });
        expect(beyond.data).toEqual([]);
        expect(beyond.pagination).toMatchObject({ page: 4, total: 5, nextCursor: null });
    });

    it("sorts across pages, ties are broken by the id", async () => {
        const read = async (number: number) =>
            ids(
                (
                    await page(tenantId, root, "readItems", {
                        sort: [{ field: "rank", direction: "desc" }],
                        pagination: { page: number, perPage: 2 },
                    })
                ).data
            );

        expect([await read(1), await read(2), await read(3)]).toEqual([
            ["i5", "i2"],
            ["i3", "i1"],
            ["i4"],
        ]);
    });

    it.each([
        ["eq", { rank: { eq: 2 } }, ["i2", "i3"]],
        ["in", { title: { in: ["Apple", "Date"] } }, ["i1", "i4"]],
        ["range", { rank: { gt: 1, lte: 2 } }, ["i2", "i3"]],
        ["ilike", { title: { ilike: "AN" } }, ["i2"]],
        ["isNull", { score: { isNull: true } }, ["i1"]],
        ["contains", { tags: { contains: ["red"] } }, ["i1", "i3"]],
        ["a reference, as the id it is", { owner: { eq: "o1" } }, ["i1", "i2", "i3", "i4", "i5"]],
        ["a reference which does not match", { owner: { ne: "o1" } }, []],
        ["several fields", { rank: { eq: 1 }, score: { isNotNull: true } }, ["i4"]],
    ] as const)("filters with %s", async (_, filter, expected) => {
        const result = await page(tenantId, root, "readItems", { filter: filter as any });

        expect(ids(result.data)).toEqual(expected);
        expect(result.pagination.total).toBe(expected.length);
    });

    it("combines the filter with the additional filters", async () => {
        const result = await page(tenantId, root, "readItems", {
            filter: { rank: { eq: 2 } },
            additionalFilters: [{ title: { eq: "Cherry" } }],
        });

        expect(ids(result.data)).toEqual(["i3"]);
    });

    it("resolves includes and returns metadata", async () => {
        const result = await page(tenantId, root, "readItems", {
            include: "owner",
            metadata: "all",
            pagination: { page: 1, perPage: 1 },
        });

        expect(result.data).toMatchObject([
            { data: { id: "i1", owner: { data: { fullName: "Ann" } } } },
        ]);
    });

    it("is empty for a new tenant", async () => {
        expect(await page(unknownTenantId, root, "readItems")).toEqual({
            data: [],
            pagination: {
                page: 1,
                perPage: 1000,
                offset: 0,
                total: 0,
                nextCursor: null,
                previousCursor: null,
            },
        });
    });

    it.each([
        [{ filter: { note: { eq: "" } } }, "Filter field 'note' is not indexed"],
        [{ filter: { rank: { like: "1" } as any, tags: { gt: 1 } } }, "operator"],
        [{ sort: [{ field: "note" }] }, "Sort field 'note' is not indexed"],
        [{ sort: [{ field: "rank", direction: "asc; DROP TABLE read_items" }] }, "direction"],
        [{ pagination: { page: 0 } }, "invalid page '0'"],
        [{ pagination: { page: 1.5 } }, "invalid page '1.5'"],
        [{ pagination: { page: 1, perPage: 0 } }, "invalid perPage '0'"],
        [{ pagination: { perPage: 1001 } }, "invalid perPage '1001' - use at most 1000"],
    ])("rejects %j, also before a tenant has data", async (params, message) => {
        for (const tenant of [tenantId, unknownTenantId]) {
            await expect(page(tenant, root, "readItems", params as any)).rejects.toThrow(message);
        }
    });
});

describe("getPaginated with cursors", () => {
    type Params = NonNullable<Parameters<typeof sq.getPaginated<"readItems">>[3]>;
    const page = (params?: Params) => sq.getPaginated(tenantId, root, "readItems", params);
    const sql = (query: string) => runInTransaction(`s_${tenantId}`, db => db.query(query));

    afterEach(insertItems);

    /** follows the cursors of one direction, starting with the given page */
    async function walk(params: Params, cursorName: "after" | "before") {
        const pages = [await page(params)];
        const { perPage } = params.pagination!;

        for (;;) {
            const { nextCursor, previousCursor } = pages[pages.length - 1]!.pagination;
            const cursor = cursorName === "after" ? nextCursor : previousCursor;

            if (cursor === null) {
                return pages;
            }

            expect(pages.length).toBeLessThan(20);
            pages.push(await page({ ...params, pagination: { perPage, [cursorName]: cursor } }));
        }
    }

    it.each([
        ["the id", []],
        ["a column with ties", [{ field: "rank", direction: "asc" }]],
        ["nulls ascending", [{ field: "score", direction: "asc" }]],
        ["nulls descending", [{ field: "score", direction: "desc" }]],
        [
            "mixed directions",
            [
                { field: "rank", direction: "desc" },
                { field: "score", direction: "asc" },
                { field: "title", direction: "desc" },
            ],
        ],
        [
            "a nullable column first",
            [
                { field: "score", direction: "desc" },
                { field: "rank", direction: "asc" },
            ],
        ],
        ["an array", [{ field: "tags", direction: "desc" }]],
    ] as const)("reaches every entry in both directions, sorted by %s", async (_, sort) => {
        // more nulls, ties and numbers which javascript cannot tell apart
        await sql(
            `INSERT INTO read_items (id, title, rank, score, tags, owner, coOwners, note) VALUES
                ('i6', 'Fig', 1, NULL, '[]', 'o1', '[]', ''),
                ('i7', 'Fig', 2, 1.5, '["red"]', 'o1', '[]', ''),
                ('i8', 'Grape', 9007199254740993, 0.1000000000000000001, '[]', 'o1', '[]', ''),
                ('i9', 'Grape', 9007199254740992, 0.1, '[]', 'o1', '[]', '');`
        );
        const expected = ids(await sq.getAll(tenantId, root, "readItems", { sort: sort as any }));
        expect(expected).toHaveLength(9);

        for (const perPage of [1, 2, 4]) {
            const forward = await walk({ sort: sort as any, pagination: { perPage } }, "after");

            expect(forward.flatMap(p => ids(p.data))).toEqual(expected);
            forward.forEach((p, i) =>
                expect(p.pagination).toMatchObject({
                    page: i + 1,
                    offset: i * perPage,
                    total: 9,
                })
            );

            const last = { perPage, page: forward.length };
            const backward = await walk({ sort: sort as any, pagination: last }, "before");

            expect(backward.reverse().flatMap(p => ids(p.data))).toEqual(expected);
        }
    });

    it("continues after a page which was chosen by its number, with the filter", async () => {
        const params = { filter: { rank: { lt: 3 } } };
        const second = await page({ ...params, pagination: { page: 2, perPage: 1 } });
        const third = await page({
            ...params,
            pagination: { perPage: 1, after: second.pagination.nextCursor! },
        });

        expect(ids(third.data)).toEqual(["i3"]);
        expect(third.pagination).toMatchObject({ page: 3, offset: 2, total: 4 });
    });

    it("neither skips nor repeats entries when others are added or deleted", async () => {
        const first = await page({ pagination: { perPage: 2 } });

        await sql("DELETE FROM read_items WHERE id IN ('i1', 'i2');");
        await sql(
            "INSERT INTO read_items (id, title, rank, tags, owner, coOwners, note) VALUES ('i0', '', 1, '[]', 'o1', '[]', '');"
        );
        const second = await page({
            pagination: { perPage: 2, after: first.pagination.nextCursor! },
        });

        expect(ids(second.data)).toEqual(["i3", "i4"]);
        expect(second.pagination).toMatchObject({ page: 2, offset: 1, total: 4 });
    });

    it("returns the first page if there is no whole page before the cursor any more", async () => {
        const second = await page({ pagination: { page: 2, perPage: 2 } });
        await sql("DELETE FROM read_items WHERE id = 'i1';");

        const previous = await page({
            pagination: { perPage: 2, before: second.pagination.previousCursor! },
        });

        expect(ids(previous.data)).toEqual(["i2", "i3"]);
        expect(previous.pagination).toMatchObject({
            page: 1,
            offset: 0,
            previousCursor: null,
        });
    });

    it("leads back if everything after the cursor was deleted", async () => {
        const first = await page({ pagination: { perPage: 2 } });
        await sql("DELETE FROM read_items WHERE id > 'i2';");

        const empty = await page({
            pagination: { perPage: 2, after: first.pagination.nextCursor! },
        });
        expect(empty.data).toEqual([]);
        expect(empty.pagination).toMatchObject({ total: 2, offset: 2, nextCursor: null });

        const back = await page({
            pagination: { perPage: 2, before: empty.pagination.previousCursor! },
        });
        expect(ids(back.data)).toEqual(["i1", "i2"]);
    });

    it("rejects invalid cursors and cursors of another sort order", async () => {
        const cursor = (await page({ pagination: { perPage: 1 } })).pagination.nextCursor!;

        for (const pagination of [{ after: "nonsense" }, { before: "" }]) {
            await expect(page({ pagination })).rejects.toThrow("invalid cursor");
        }
        await expect(
            page({ sort: [{ field: "rank" }], pagination: { after: cursor } })
        ).rejects.toThrow("another projection or sort order");
        await expect(
            sq.getPaginated(tenantId, root, "readOwners", { pagination: { after: cursor } })
        ).rejects.toThrow("another projection or sort order");

        for (const pagination of [
            { page: 1, after: cursor },
            { after: cursor, before: cursor },
        ]) {
            await expect(page({ pagination })).rejects.toThrow("only one of");
        }
    });
});

describe("getAll", () => {
    it("returns all entries which match, sorted", async () => {
        const result = await sq.getAll(tenantId, root, "readItems", {
            filter: { rank: { lt: 3 } },
            sort: [{ field: "title", direction: "desc" }],
        });

        expect(ids(result)).toEqual(["i4", "i3", "i2", "i1"]);
    });

    it("is not limited to a page", async () => {
        await runInTransaction(`s_${manyTenantId}`, db =>
            db.query(
                "INSERT INTO read_owners (id, fullName) SELECT 'o' || n, 'n' FROM generate_series(1, 2500) n;"
            )
        );

        expect(await sq.getAll(manyTenantId, root, "readOwners")).toHaveLength(2500);
    });

    it("is empty for a new tenant", async () => {
        expect(await sq.getAll(unknownTenantId, root, "readItems")).toEqual([]);
    });
});

// checked by tsc, never run
export async function typesOfReads() {
    const plain = await sq.getById(tenantId, root, "readItems", "i1");
    expectTypeOf(plain!.owner).toEqualTypeOf<string>();
    expectTypeOf(plain!.editor).toEqualTypeOf<string | null>();

    // only the included references are resolved
    const one = await sq.getById(tenantId, root, "readItems", "i1", { include: "owner" });
    expectTypeOf(one!.owner.fullName).toEqualTypeOf<string>();
    expectTypeOf(one!.editor).toEqualTypeOf<string | null>();

    const [included] = await sq.getAll(tenantId, root, "readItems", { include: "owner" });
    expectTypeOf(included!.owner.fullName).toEqualTypeOf<string>();
    expectTypeOf(included!.coOwners).toEqualTypeOf<string[]>();

    const arrays = await sq.getPaginated(tenantId, root, "readItems", {
        include: ["editor", "coOwners"],
    });
    expectTypeOf(arrays.data[0]!.owner).toEqualTypeOf<string>();
    expectTypeOf(arrays.data[0]!.editor!.fullName).toEqualTypeOf<string>();
    expectTypeOf(arrays.data[0]!.coOwners[0]!.fullName).toEqualTypeOf<string>();
    // an id of an array can point to nothing
    type CoOwner = (typeof arrays.data)[number]["coOwners"][number];
    expectTypeOf<Extract<CoOwner, null>>().toEqualTypeOf<null>();
    // @ts-expect-error possibly null
    expectTypeOf(arrays.data[0]!.editor.fullName);

    await sq.command(tenantId, root, async ({ getById, getPaginated, getAll }) => {
        const row = await getById("readItems", "i1", { include: "owner" });
        expectTypeOf(row!.editor).toEqualTypeOf<string | null>();
        const page = await getPaginated("readItems", { include: "owner" });
        expectTypeOf(page.data[0]!.owner.fullName).toEqualTypeOf<string>();
        expectTypeOf((await getAll("readItems"))[0]!.owner).toEqualTypeOf<string>();
    });

    const paged = await sq.getPaginated(tenantId, root, "readItems", { metadata: "all" });
    expectTypeOf(paged.data[0]!.metadata.lastSerial).toBeNumber();
    expectTypeOf(paged.pagination.nextCursor).toEqualTypeOf<string | null>();
    // @ts-expect-error null on the last page, which would start again from the first one
    await sq.getPaginated(tenantId, root, "readItems", { pagination: { after: null } });

    // @ts-expect-error not a field
    await sq.getPaginated(tenantId, root, "readItems", { sort: [{ field: "nope" }] });
    // @ts-expect-error not a reference of this projection
    await sq.getAll(tenantId, root, "readItems", { include: "title" });
    // @ts-expect-error not a projection
    await sq.getAll(tenantId, root, "nope");
}

describe("references", () => {
    const validate = (fields: object) =>
        runInTransaction("sequential", db =>
            validateSchema(db, {
                events: [],
                projections: [{ ...owners, name: "refs", fields } as any],
            })
        );

    it.each([
        ["a field", { a: { projection: "nope" } }],
        ["an array", { a: { elementType: { projection: "nope" } } }],
        ["an object", { a: { data: { b: { projection: "nope" } } } }],
    ])("to unknown projections in %s are rejected on deploy", async (_, fields) => {
        await expect(validate(fields)).rejects.toThrow("unknown projection 'nope'");
    });
});
