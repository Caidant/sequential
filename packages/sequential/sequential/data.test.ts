import { beforeAll, describe, expect, it } from "vitest";
import { projectionDataAll, projectionDataById, projectionDataPage } from "@/sequential/data";
import { migrate } from "@/sequential/db/migration";
import { createDatabase, runInTransaction } from "@/sequential/db/postgres";
import { createDataTables } from "@/sequential/deploy/dataTables";
import type { DeploymentSchema, Projection } from "@/sequential/types";

const root = { superuser: true } as const;
const tenantId = "test_includes";
const tenantDb = `s_${tenantId}`;

const projection = (name: string, fields: Projection["fields"]): Projection => ({
    name,
    dataTableName: name,
    fields,
    upsert: {},
    logic: () => ({}),
});

const schema: DeploymentSchema = {
    events: [],
    projections: [
        projection("companies", { companyName: "String", size: "Int" }),
        projection("authors", {
            fullName: "String",
            mainCompany: { projection: "companies" },
        }),
        projection("posts", {
            mainAuthor: { projection: "authors" },
            editor: { projection: "authors", nullable: true },
            coAuthors: { elementType: { projection: "authors" } },
            reviewers: { elementType: { projection: "authors" }, nullable: true },
        }),
        projection("orders", {
            shipping: {
                data: {
                    note: "String",
                    carrier: { projection: "companies" },
                    contact: { projection: "authors", nullable: true },
                },
                nullable: true,
            },
            items: {
                elementType: { data: { label: "String", author: { projection: "authors" } } },
            },
            extra: {
                data: {
                    inner: {
                        data: {
                            authors: { elementType: { projection: "authors" } },
                            optional: {
                                elementType: { projection: "authors" },
                                nullable: true,
                            },
                        },
                    },
                },
            },
            groups: {
                elementType: {
                    elementType: { data: { author: { projection: "authors" } } },
                },
            },
        }),
        projection("invoices", { placed: { projection: "orders" } }),
    ],
};

const company = { id: "co1", companyName: "Acme", size: 7 };
const ann = { id: "a1", fullName: "Ann", mainCompany: "co1" };
const bob = { id: "a2", fullName: "Bob", mainCompany: "co1" };

const order = {
    shipping: { note: "fast", carrier: "co1", contact: "a2" },
    items: [
        { label: "first", author: "a2" },
        { label: "second", author: "a1" },
    ],
    extra: { inner: { authors: ["a2", "a1"], optional: ["a1"] } },
    groups: [[{ author: "a1" }], []],
};
const emptyOrder = {
    shipping: null,
    items: [],
    extra: { inner: { authors: [], optional: null } },
    groups: [],
};
const orders = {
    o1: order,
    o2: emptyOrder,
    o3: { ...emptyOrder, shipping: { note: "slow", carrier: "co1", contact: null } },
    gaps: {
        ...emptyOrder,
        extra: { inner: { authors: ["gone", "a1", null], optional: null } },
        groups: [[{ author: "a2" }]],
    },
    broken: { ...emptyOrder, items: [{ label: "lost", author: "gone" }] },
};

const read = (name: string, id: string, include: string | string[], metadata?: "all") =>
    projectionDataById(schema, tenantId, root, name, id, { include, metadata } as any);
const readPost = (id: string, include: string | string[], metadata?: "all") =>
    projectionDataById(schema, tenantId, root, "posts", id, { include, metadata } as any);

describe("projectionDataById includes", () => {
    beforeAll(async () => {
        await migrate();
        await createDatabase(tenantDb);
        await runInTransaction(tenantDb, db =>
            db.query("DROP TABLE IF EXISTS companies, authors, posts, orders, invoices;")
        );
        // the tenant is removed in the same transaction, so other tests never see it
        await runInTransaction("sequential", async db => {
            await db.query("INSERT INTO tenant (id) VALUES ($1);", [tenantId]);
            await createDataTables(db, schema);
            await db.query("DELETE FROM tenant WHERE id = $1;", [tenantId]);
        });
        await runInTransaction(tenantDb, async db => {
            await db.query(
                "INSERT INTO companies (id, companyName, size) VALUES ('co1', 'Acme', 7);"
            );
            await db.query(
                "INSERT INTO authors (id, fullName, mainCompany) VALUES ('a1', 'Ann', 'co1'), ('a2', 'Bob', 'co1');"
            );
            await db.query(
                `INSERT INTO posts (id, mainAuthor, editor, coAuthors, reviewers) VALUES
                    ('p1', 'a1', 'a2', '["a2","a1"]', '["a1"]'),
                    ('p2', 'a1', NULL, '[]', NULL),
                    ('gaps', 'a1', 'gone', '["a1","gone",null,"a2","a1"]', '[null]');`
            );
            for (const [id, { shipping, items, extra, groups }] of Object.entries(orders)) {
                await db.query(
                    "INSERT INTO orders (id, shipping, items, extra, groups) VALUES ($1, $2, $3, $4, $5);",
                    [
                        id,
                        shipping && JSON.stringify(shipping),
                        JSON.stringify(items),
                        JSON.stringify(extra),
                        JSON.stringify(groups),
                    ]
                );
            }
            await db.query("INSERT INTO invoices (id, placed) VALUES ('i1', 'o1');");
        });
    });

    it("resolves a reference and a nullable reference", async () => {
        expect(await readPost("p1", ["mainAuthor", "editor"])).toMatchObject({
            id: "p1",
            mainAuthor: ann,
            editor: bob,
        });
    });

    it("returns null for an empty nullable reference", async () => {
        expect(await readPost("p2", "editor")).toMatchObject({ editor: null });
    });

    it("resolves reference arrays in their stored order", async () => {
        expect(await readPost("p1", ["coAuthors", "reviewers"])).toMatchObject({
            coAuthors: [bob, ann],
            reviewers: [ann],
        });
    });

    it("keeps empty and null reference arrays", async () => {
        expect(await readPost("p2", ["coAuthors", "reviewers"])).toMatchObject({
            coAuthors: [],
            reviewers: null,
        });
    });

    it("resolves nested includes", async () => {
        expect(
            await readPost("p1", ["mainAuthor.mainCompany", "coAuthors.mainCompany"])
        ).toMatchObject({
            mainAuthor: { ...ann, mainCompany: company },
            coAuthors: [
                { ...bob, mainCompany: company },
                { ...ann, mainCompany: company },
            ],
        });
    });

    it("wraps included records with their metadata", async () => {
        expect(await readPost("p1", ["mainAuthor", "coAuthors"], "all")).toMatchObject({
            data: {
                mainAuthor: { data: ann, metadata: { lastSerial: 0 } },
                coAuthors: [
                    { data: bob, metadata: { lastSerial: 0 } },
                    { data: ann, metadata: { lastSerial: 0 } },
                ],
            },
            metadata: { lastSerial: 0 },
        });
    });

    it("resolves references inside of an object", async () => {
        expect(await read("orders", "o1", ["shipping.carrier", "shipping.contact"])).toEqual({
            id: "o1",
            ...order,
            shipping: { note: "fast", carrier: company, contact: bob },
        });
    });

    it("keeps empty nullable objects and references", async () => {
        expect(await read("orders", "o2", "shipping.contact")).toMatchObject({
            shipping: null,
        });
        expect(await read("orders", "o3", "shipping.contact")).toMatchObject({
            shipping: { note: "slow", carrier: "co1", contact: null },
        });
    });

    it("resolves references inside of arrays of objects in their stored order", async () => {
        expect(await read("orders", "o1", "items.author")).toEqual({
            id: "o1",
            ...order,
            items: [
                { label: "first", author: bob },
                { label: "second", author: ann },
            ],
        });
        expect(await read("orders", "o2", "items.author")).toMatchObject({ items: [] });
    });

    it("resolves reference arrays nested in objects, also empty and null ones", async () => {
        const include = ["extra.inner.authors", "extra.inner.optional"];

        expect(await read("orders", "o1", include)).toMatchObject({
            extra: { inner: { authors: [bob, ann], optional: [ann] } },
        });
        expect(await read("orders", "o2", include)).toMatchObject({
            extra: { inner: { authors: [], optional: null } },
        });
    });

    it("resolves references inside of arrays of arrays", async () => {
        expect(await read("orders", "o1", "groups.author")).toMatchObject({
            groups: [[{ author: ann }], []],
        });
    });

    it("continues an include behind a reference in an object or array", async () => {
        expect(
            await read("orders", "o1", ["items.author.mainCompany", "shipping.contact.mainCompany"])
        ).toMatchObject({
            shipping: { carrier: "co1", contact: { ...bob, mainCompany: company } },
            items: [
                { author: { ...bob, mainCompany: company } },
                { author: { ...ann, mainCompany: company } },
            ],
        });
    });

    it("resolves references in objects of an included record", async () => {
        expect(
            await read("invoices", "i1", ["placed.shipping.carrier", "placed.items.author"])
        ).toMatchObject({
            placed: {
                id: "o1",
                shipping: { carrier: company, contact: "a2" },
                items: [{ author: bob }, { author: ann }],
            },
        });
    });

    it("wraps records included in objects and arrays with their metadata", async () => {
        const wrapped = (data: object) => ({ data, metadata: { lastSerial: 0 } });

        expect(
            await read("orders", "o1", ["shipping.carrier", "items.author.mainCompany"], "all")
        ).toMatchObject({
            data: {
                shipping: { note: "fast", carrier: wrapped(company) },
                items: [
                    { label: "first", author: wrapped({ mainCompany: wrapped(company) }) },
                    { label: "second", author: wrapped({ fullName: "Ann" }) },
                ],
            },
        });
    });

    it("fails if a required reference inside of an array does not exist", async () => {
        await expect(read("orders", "broken", "items.author")).rejects.toThrow(
            "Referenced record not found for required reference field 'items.author'"
        );
    });

    it("returns null for null and missing ids of a reference array, in their places", async () => {
        const result = await read("posts", "gaps", ["coAuthors", "reviewers"]);

        expect(result).toMatchObject({ reviewers: [null] });
        expect((result as any).coAuthors).toEqual([ann, null, null, bob, ann]);
        expect(await read("orders", "gaps", "extra.inner.authors")).toMatchObject({
            extra: { inner: { authors: [null, ann, null] } },
        });
        expect(await read("posts", "gaps", "coAuthors", "all")).toMatchObject({
            data: { coAuthors: [{ data: ann }, null, null, { data: bob }, { data: ann }] },
        });
    });

    it("returns null for a nullable reference to a missing record", async () => {
        expect(await read("posts", "gaps", "editor")).toMatchObject({ editor: null });
    });

    it("includes a record which is used by several paths as each path asks for it", async () => {
        const result = await read("posts", "p1", ["mainAuthor", "coAuthors.mainCompany"]);

        expect(result).toMatchObject({
            mainAuthor: ann,
            coAuthors: [
                { ...bob, mainCompany: company },
                { ...ann, mainCompany: company },
            ],
        });
    });

    it.each([
        ["getById", () => read("posts", "p1", "mainAuthor")],
        [
            "getAll",
            async () =>
                (
                    await projectionDataAll(schema, tenantId, root, "posts", {
                        include: "mainAuthor",
                    })
                ).find(post => post.id === "p1"),
        ],
        [
            "getPaginated",
            async () =>
                (
                    await projectionDataPage(schema, tenantId, root, "posts", {
                        include: "mainAuthor",
                    })
                ).data.find(post => post.id === "p1"),
        ],
    ])("%s reads included records as of the same moment as the rows", async (_, readFirst) => {
        let reading: Promise<unknown> | undefined;

        try {
            // lets the read of the rows pass and holds the one of the included records back
            await runInTransaction(tenantDb, async db => {
                await db.query("LOCK TABLE authors IN ACCESS EXCLUSIVE MODE;");
                reading = readFirst();
                await expect
                    .poll(async () => {
                        const waiting = await db.query(
                            "SELECT 1 FROM pg_locks WHERE NOT granted AND relation = 'authors'::regclass;"
                        );
                        return waiting.rowCount;
                    })
                    .toBeGreaterThan(0);
                await db.query("UPDATE authors SET fullName = 'Changed' WHERE id = 'a1';");
            });

            expect(await reading).toMatchObject({ mainAuthor: ann });
        } finally {
            await runInTransaction(tenantDb, db =>
                db.query("UPDATE authors SET fullName = 'Ann' WHERE id = 'a1';")
            );
        }
    });
});
