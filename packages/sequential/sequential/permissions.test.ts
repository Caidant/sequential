import { afterAll, beforeAll, describe, expect, expectTypeOf, it } from "vitest";
import {
    defineEvent,
    defineProjection,
    newSequential,
    PermissionError,
    type Caller,
} from "@/index";
import { migrate } from "@/sequential/db/migration";
import { createDatabase, runInTransaction } from "@/sequential/db/postgres";
import { createDataTables } from "@/sequential/deploy/dataTables";

const changed = defineEvent({ name: "PermChanged", payloadFields: { id: "ID" } });

const companies = defineProjection([changed], {
    name: "perm_companies",
    dataTableName: "perm_companies",
    fields: { companyName: "String", revenue: "Int" },
    upsert: { PermChanged: "id" },
    permissions: { read: ["company"], fields: { revenue: { read: ["finance"] } } },
    logic: () => ({ companyName: "", revenue: 0 }),
});

const people = defineProjection([changed], {
    name: "perm_people",
    dataTableName: "perm_people",
    fields: {
        nickname: "String",
        salary: "Int",
        employer: { projection: "perm_companies" },
        address: { data: { city: "String", street: "String" }, nullable: true },
        contacts: { elementType: { data: { label: "String", phone: "String" } } },
    },
    // the types do not know that objects can be indexed
    index: ["nickname", "salary", "address" as "nickname", "employer"],
    upsert: { PermChanged: "id" },
    permissions: {
        read: ["staff"],
        fields: {
            salary: { read: ["hr"] },
            "address.street": { read: ["hr"] },
            "contacts.phone": { read: ["hr"] },
            nickname: { read: ["staff", "public"] },
        },
    },
    logic: () => ({
        nickname: "",
        salary: 0,
        employer: "",
        address: null,
        contacts: [],
    }),
});

const hidden = defineProjection([changed], {
    name: "perm_hidden",
    dataTableName: "perm_hidden",
    fields: { secret: "String" },
    upsert: { PermChanged: "id" },
    logic: () => ({ secret: "" }),
});

const links = defineProjection([changed], {
    name: "perm_links",
    dataTableName: "perm_links",
    fields: {
        target: { projection: "perm_hidden" },
        person: { projection: "perm_people" },
    },
    upsert: { PermChanged: "id" },
    permissions: { read: ["staff"], fields: { person: { read: ["hr"] } } },
    logic: () => ({ target: "", person: "" }),
});

const orders = defineProjection([changed], {
    name: "perm_orders",
    dataTableName: "perm_orders",
    fields: {
        delivery: {
            data: {
                recipient: { projection: "perm_people" },
                courier: { projection: "perm_people" },
            },
        },
        lines: {
            elementType: {
                data: {
                    note: "String",
                    supplier: { projection: "perm_companies" },
                    secret: { projection: "perm_hidden" },
                },
            },
        },
    },
    upsert: { PermChanged: "id" },
    permissions: {
        read: ["staff"],
        fields: { "delivery.courier": { read: ["hr"] }, "lines.note": { read: ["hr"] } },
    },
    logic: () => ({ delivery: { recipient: "", courier: "" }, lines: [] }),
});

const sq = newSequential([changed], [companies, people, hidden, links, orders], []);

const tenantId = "test_permissions";
const tenantDb = `s_${tenantId}`;

const root: Caller = { superuser: true };
const staff: Caller = { scopes: ["staff"] };
const hr: Caller = { scopes: ["hr"] };
const staffHr: Caller = { scopes: ["staff", "hr"] };
const publicOnly: Caller = { scopes: ["public"] };
const nobody: Caller = { scopes: [] };

const full = {
    id: "p1",
    nickname: "Ann",
    salary: 100,
    employer: "c1",
    address: { city: "Bonn", street: "Main 1" },
    contacts: [{ label: "work", phone: "123" }],
};

const readPerson = (caller: Caller, params?: any) =>
    sq.getById(tenantId, caller, "perm_people", "p1", params);

// commands create the tenant
const removeTenant = () =>
    runInTransaction("sequential", async db => {
        await db.query("DELETE FROM projection_deployment_done WHERE tenant_id = $1;", [tenantId]);
        await db.query("DELETE FROM tenant WHERE id = $1;", [tenantId]);
    });

afterAll(removeTenant);

beforeAll(async () => {
    const schema = {
        events: [changed],
        projections: [companies, people, hidden, links, orders],
    };

    await migrate();
    await createDatabase(tenantDb);
    await removeTenant();
    await runInTransaction(tenantDb, db =>
        db.query(
            "DROP TABLE IF EXISTS perm_companies, perm_people, perm_hidden, perm_links, perm_orders;"
        )
    );
    // the tenant is removed in the same transaction, so other tests never see it
    await runInTransaction("sequential", async db => {
        await db.query("INSERT INTO tenant (id) VALUES ($1);", [tenantId]);
        await createDataTables(db, schema);
        await db.query("DELETE FROM tenant WHERE id = $1;", [tenantId]);
    });
    await runInTransaction(tenantDb, async db => {
        await db.query(
            "INSERT INTO perm_companies (id, companyName, revenue) VALUES ('c1', 'Acme', 7);"
        );
        await db.query(
            "INSERT INTO perm_people (id, nickname, salary, employer, address, contacts) VALUES ('p1', 'Ann', 100, 'c1', $1, $2);",
            [JSON.stringify(full.address), JSON.stringify(full.contacts)]
        );
        await db.query("INSERT INTO perm_hidden (id, secret) VALUES ('h1', 's');");
        await db.query("INSERT INTO perm_links (id, target, person) VALUES ('l1', 'h1', 'p1');");
        await db.query("INSERT INTO perm_orders (id, delivery, lines) VALUES ('o1', $1, $2);", [
            JSON.stringify({ recipient: "p1", courier: "p1" }),
            JSON.stringify([{ note: "n", supplier: "c1", secret: "h1" }]),
        ]);
    });
});

describe("read permissions", () => {
    it("returns everything to superusers, also without any permissions", async () => {
        expect(await readPerson(root)).toEqual(full);
        expect(await sq.getAll(tenantId, root, "perm_hidden")).toEqual([{ id: "h1", secret: "s" }]);
    });

    it("gives no access by default", async () => {
        for (const caller of [nobody, staffHr]) {
            await expect(sq.getAll(tenantId, caller, "perm_hidden")).rejects.toThrow(
                PermissionError
            );
        }
        await expect(readPerson(nobody)).rejects.toThrow(PermissionError);
        await expect(sq.getPaginated(tenantId, nobody, "perm_people")).rejects.toThrow(
            PermissionError
        );
        // also before anything was published for a tenant
        await expect(sq.getAll("perm_unknown", nobody, "perm_people")).rejects.toThrow(
            PermissionError
        );
    });

    it("omits fields which have other permissions, also nested ones", async () => {
        const expected = {
            id: "p1",
            nickname: "Ann",
            employer: "c1",
            address: { city: "Bonn" },
            contacts: [{ label: "work" }],
        };

        expect(await readPerson(staff)).toEqual(expected);
        expect((await sq.getPaginated(tenantId, staff, "perm_people")).data).toEqual([expected]);
        expect(await sq.getAll(tenantId, staff, "perm_people")).toEqual([expected]);
        expect(await readPerson(staff, { metadata: "all" })).toMatchObject({ data: expected });
        expect(((await readPerson(staff, { metadata: "all" })) as any).data).toEqual(expected);
    });

    it("does not use the projection permissions for a field which has its own", async () => {
        // hr may not read the projection, only these fields
        expect(await readPerson(hr)).toEqual({
            id: "p1",
            salary: 100,
            address: { street: "Main 1" },
            contacts: [{ phone: "123" }],
        });
        expect(await readPerson(publicOnly)).toEqual({ id: "p1", nickname: "Ann" });
        expect(await readPerson(staffHr)).toEqual(full);
    });

    it("filters the rows of included references by their own permissions", async () => {
        const caller: Caller = { scopes: ["staff", "company"] };

        expect((await readPerson(caller, { include: "employer" }))!.employer).toEqual({
            id: "c1",
            companyName: "Acme",
        });
        expect(
            ((await readPerson(caller, { include: "employer", metadata: "all" })) as any).data
                .employer
        ).toEqual({ data: { id: "c1", companyName: "Acme" }, metadata: { lastSerial: 0 } });
    });

    it("rejects includes which the caller may not read", async () => {
        // the referenced projection
        await expect(readPerson(staff, { include: "employer" })).rejects.toThrow(
            "not allowed to read projection 'perm_companies'"
        );
        await expect(
            sq.getAll(tenantId, staff, "perm_links", { include: "target" })
        ).rejects.toThrow("not allowed to read projection 'perm_hidden'");
        // the reference field itself
        await expect(
            sq.getAll(tenantId, staff, "perm_links", { include: "person" })
        ).rejects.toThrow("not allowed to include field 'person'");
        // further down the path
        await expect(
            sq.getAll(tenantId, staffHr, "perm_links", { include: "person.employer" })
        ).rejects.toThrow("not allowed to read projection 'perm_companies'");
    });

    it("filters records included in objects and arrays by their own permissions", async () => {
        const caller: Caller = { scopes: ["staff", "company"] };
        const company = { id: "c1", companyName: "Acme" };
        const recipient = {
            id: "p1",
            nickname: "Ann",
            employer: company,
            address: { city: "Bonn" },
            contacts: [{ label: "work" }],
        };
        const include = ["delivery.recipient.employer", "lines.supplier"] as any;

        expect(await sq.getById(tenantId, caller, "perm_orders", "o1", { include })).toEqual({
            id: "o1",
            delivery: { recipient },
            lines: [{ supplier: company, secret: "h1" }],
        });

        const wrapped = (data: object) => ({ data, metadata: { lastSerial: 0 } });

        expect(
            await sq.getAll(tenantId, caller, "perm_orders", { include, metadata: "all" })
        ).toEqual([
            wrapped({
                id: "o1",
                delivery: { recipient: wrapped({ ...recipient, employer: wrapped(company) }) },
                lines: [{ supplier: wrapped(company), secret: "h1" }],
            }),
        ]);
    });

    it.each([
        [
            "a hidden reference in an object",
            "delivery.courier",
            "not allowed to include field 'delivery.courier'",
        ],
        [
            "an unreadable projection in an array",
            "lines.secret",
            "not allowed to read projection 'perm_hidden'",
        ],
        [
            "an unreadable projection behind a reference in an object",
            "delivery.recipient.employer",
            "not allowed to read projection 'perm_companies'",
        ],
    ])("rejects an include of %s", async (_, include, message) => {
        const params = { include: include as any };

        await expect(sq.getById(tenantId, staff, "perm_orders", "o1", params)).rejects.toThrow(
            message
        );
        await expect(sq.getAll(tenantId, staff, "perm_orders", params)).rejects.toThrow(message);
        await expect(sq.getPaginated(tenantId, staff, "perm_orders", params)).rejects.toThrow(
            message
        );
    });

    it.each([
        ["a hidden field", { filter: { salary: { gt: 1 } } }, "salary"],
        [
            "a hidden field in additionalFilters",
            { additionalFilters: [{ salary: { gt: 1 } }] },
            "salary",
        ],
        [
            "a partly hidden field",
            { filter: { address: { contains: { street: "Main 1" } } } },
            "address",
        ],
        ["sorting by a hidden field", { sort: [{ field: "salary" }] }, "salary"],
        ["sorting by a partly hidden field", { sort: [{ field: "address" }] }, "address"],
    ])("rejects %s, which would leak its value", async (_, params, field) => {
        const message = `not allowed to filter or sort by field '${field}'`;

        await expect(sq.getAll(tenantId, staff, "perm_people", params as any)).rejects.toThrow(
            message
        );
        await expect(
            sq.getPaginated(tenantId, staff, "perm_people", params as any)
        ).rejects.toThrow(message);
        await expect(
            sq.command(tenantId, staff, ({ getAll }) => getAll("perm_people", params as any))
        ).rejects.toThrow(message);
        // getById has filters, but no sorting
        if (!("sort" in params)) {
            await expect(readPerson(staff, params)).rejects.toThrow(message);
        }
        await expect(
            sq.getAll(tenantId, staffHr, "perm_people", params as any)
        ).resolves.toHaveLength(1);
    });

    it("allows filters and sorting by readable fields", async () => {
        const rows = await sq.getAll(tenantId, staff, "perm_people", {
            filter: { nickname: { eq: "Ann" } },
            sort: [{ field: "nickname" }],
        });

        expect(rows).toHaveLength(1);
    });

    it("checks the reads of a command", async () => {
        await sq.command(tenantId, staff, async ({ getById, getPaginated, getAll }) => {
            expect(await getById("perm_people", "p1")).not.toHaveProperty("salary");
            expect((await getPaginated("perm_people")).data[0]).not.toHaveProperty("salary");
            expect((await getAll("perm_people"))[0]).not.toHaveProperty("salary");
            await expect(getAll("perm_hidden")).rejects.toThrow(PermissionError);
        });
    });

    it("returns rows of a command for callers with field permissions only", async () => {
        const rows = await sq.command(tenantId, hr, ({ getAll }) => getAll("perm_people"));

        expect(rows).toEqual([expect.objectContaining({ id: "p1", salary: 100 })]);
    });
});

describe("publish permissions of the public api", () => {
    it("checks the caller of publishEvent and command", async () => {
        const event = { name: "PermChanged", payloadFields: { id: "p1" } } as const;

        await expect(sq.publishEvent(tenantId, nobody, event)).rejects.toThrow(PermissionError);
        await expect(
            sq.command(tenantId, staff, ({ publishEvent }) => publishEvent(event))
        ).rejects.toThrow(PermissionError);
    });
});

describe("types", () => {
    it("makes the fields optional which a caller might not get", async () => {
        const person = (await readPerson(root)) as never as Awaited<
            ReturnType<typeof sq.getById<"perm_people">>
        >;
        // field scopes allow to read rows without the ones of the projection, so all can be missing
        expectTypeOf(person!.employer).toEqualTypeOf<string | undefined>();
        expectTypeOf(person!.id).toEqualTypeOf<string>();

        const event = defineEvent({ name: "E", payloadFields: { id: "ID" } });
        const narrowed = defineProjection([event], {
            name: "n",
            dataTableName: "n",
            fields: { a: "String", b: "String", c: { data: { d: "String", e: "String" } } },
            upsert: { E: "id" },
            permissions: { read: ["x", "y"], fields: { b: { read: ["x"] }, "c.d": { read: [] } } },
            logic: () => ({ a: "", b: "", c: { d: "", e: "" } }),
        });
        const typed = newSequential([event], [narrowed], []);
        const row = (await Promise.resolve(null)) as Awaited<ReturnType<typeof typed.getById<"n">>>;

        expectTypeOf(row?.a).toEqualTypeOf<string | undefined>();
        type Row = NonNullable<typeof row>;
        expectTypeOf<Row["a"]>().toEqualTypeOf<string>();
        expectTypeOf<Row["b"]>().toEqualTypeOf<string | undefined>();
        expectTypeOf<Row["c"]["d"]>().toEqualTypeOf<string | undefined>();
        expectTypeOf<Row["c"]["e"]>().toEqualTypeOf<string>();
    });

    it("rejects permissions which make no sense", () => {
        const event = defineEvent({
            name: "E",
            payloadFields: { id: "ID" },
            permissions: { publish: ["s"] },
        });
        const base = {
            name: "p",
            dataTableName: "p",
            fields: { a: "String", list: { elementType: { data: { b: "String" } } } },
            upsert: { E: "id" },
            logic: () => ({ a: "", list: [] }),
        } as const;

        defineProjection([event], {
            ...base,
            permissions: { read: ["s"], fields: { "list.b": { read: ["s"] } } },
        });

        // @ts-expect-error there is no such field
        defineProjection([event], { ...base, permissions: { fields: { b: { read: ["s"] } } } });
        // @ts-expect-error writing is allowed by events
        defineProjection([event], { ...base, permissions: { create: ["s"], read: ["s"] } });
        // @ts-expect-error writing is allowed by events
        defineProjection([event], { ...base, permissions: { fields: { a: { update: ["s"] } } } });
        // @ts-expect-error unknown permission of an event
        defineEvent({ name: "F", payloadFields: {}, permissions: { update: ["s"] } });
    });
});
