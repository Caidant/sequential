import { afterAll, beforeAll, describe, expect, it } from "vitest";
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

const changed = defineEvent({ name: "ClaimsChanged", payloadFields: { id: "ID" } });

// scalar field, compared with the claim "orgId"
const companies = defineProjection([changed], {
    name: "claims_companies",
    dataTableName: "claims_companies",
    fields: { companyName: "String", orgId: "ID" },
    index: ["orgId"],
    upsert: { ClaimsChanged: "id" },
    permissions: { read: ["read"], restrict: [{ claim: "orgId", matchesField: "orgId" }] },
    logic: () => ({ companyName: "", orgId: "" }),
});

// array field, compared with the claim "org.ids"
const projects = defineProjection([changed], {
    name: "claims_projects",
    dataTableName: "claims_projects",
    fields: {
        title: "String",
        orgIds: { elementType: "ID" },
        company: { projection: "claims_companies" },
        backup: { projection: "claims_companies", nullable: true },
        related: { elementType: { projection: "claims_companies" } },
    },
    upsert: { ClaimsChanged: "id" },
    permissions: { read: ["read"], restrict: [{ claim: "org.ids", matchesField: "orgIds" }] },
    logic: () => ({ title: "", orgIds: [], company: "", backup: null, related: [] }),
});

// two restrictions, of which both have to match, one of them on a number
const docs = defineProjection([changed], {
    name: "claims_docs",
    dataTableName: "claims_docs",
    fields: { orgId: "ID", level: "Int" },
    upsert: { ClaimsChanged: "id" },
    permissions: {
        read: ["read"],
        restrict: [
            { claim: "orgId", matchesField: "orgId" },
            { claim: "level", matchesField: "level" },
        ],
    },
    logic: () => ({ orgId: "", level: 0 }),
});

// restricted by its own id
const notes = defineProjection([changed], {
    name: "claims_notes",
    dataTableName: "claims_notes",
    fields: { text: "String" },
    upsert: { ClaimsChanged: "id" },
    permissions: { read: ["read"], restrict: [{ claim: "noteIds", matchesField: "id" }] },
    logic: () => ({ text: "" }),
});

// not restricted itself, but references restricted records
const tasks = defineProjection([changed], {
    name: "claims_tasks",
    dataTableName: "claims_tasks",
    fields: {
        project: { projection: "claims_projects" },
        altProject: { projection: "claims_projects", nullable: true },
        others: { elementType: { projection: "claims_projects" } },
        meta: { data: { owner: { projection: "claims_companies" } } },
    },
    upsert: { ClaimsChanged: "id" },
    permissions: { read: ["read"] },
    logic: () => ({ project: "", altProject: null, others: [], meta: { owner: "" } }),
});

const sq = newSequential([changed], [companies, projects, docs, notes, tasks], []);

const tenantId = "test_claims";
const tenantDb = `s_${tenantId}`;

const root: Caller = { superuser: true };
const as = (claims?: Record<string, unknown>): Caller => ({ scopes: ["read"], claims });
const ids = (rows: { id: string }[]) => rows.map(row => row.id).sort();

const removeTenant = () =>
    runInTransaction("sequential", async db => {
        await db.query("DELETE FROM projection_deployment_done WHERE tenant_id = $1;", [tenantId]);
        await db.query("DELETE FROM tenant WHERE id = $1;", [tenantId]);
    });

afterAll(removeTenant);

beforeAll(async () => {
    const schema = { events: [changed], projections: [companies, projects, docs, notes, tasks] };

    await migrate();
    await createDatabase(tenantDb);
    await removeTenant();
    await runInTransaction(tenantDb, db =>
        db.query(
            "DROP TABLE IF EXISTS claims_companies, claims_projects, claims_docs, claims_notes, claims_tasks;"
        )
    );
    await runInTransaction("sequential", async db => {
        await db.query("INSERT INTO tenant (id) VALUES ($1);", [tenantId]);
        await createDataTables(db, schema);
        await db.query("DELETE FROM tenant WHERE id = $1;", [tenantId]);
    });
    await runInTransaction(tenantDb, async db => {
        await db.query(
            "INSERT INTO claims_companies (id, companyName, orgId) VALUES ('c1', 'Acme', 'a'), ('c2', 'Globex', 'b'), ('c3', 'Initech', 'a');"
        );

        const project = (
            id: string,
            orgIds: string[],
            company: string,
            backup: string | null = null,
            related: string[] = []
        ) =>
            db.query(
                "INSERT INTO claims_projects (id, title, orgIds, company, backup, related) VALUES ($1::varchar, $1::text, $2, $3, $4, $5);",
                [id, JSON.stringify(orgIds), company, backup, JSON.stringify(related)]
            );

        await project("p1", ["a"], "c1");
        await project("p2", ["b", "c"], "c2");
        await project("p3", ["a", "b"], "c2");
        await project("p4", ["a"], "c1", "c2", ["c1", "c2"]);
        await project("p5", ["d"], "nothing");

        await db.query(
            "INSERT INTO claims_docs (id, orgId, level) VALUES ('d1', 'a', 1), ('d2', 'a', 2), ('d3', 'b', 1);"
        );
        const task = (
            id: string,
            project: string,
            owner: string,
            altProject: string | null = null,
            others: string[] = []
        ) =>
            db.query(
                "INSERT INTO claims_tasks (id, project, altProject, others, meta) VALUES ($1, $2, $3, $4, $5);",
                [id, project, altProject, JSON.stringify(others), JSON.stringify({ owner })]
            );

        // for org "a": p1 is fine, p3 can be read but its company c2 not, p2 and p5 not at all
        await task("t1", "p1", "c1");
        await task("t2", "p3", "c1");
        await task("t3", "p2", "c1");
        await task("t4", "p1", "c1", "p3", ["p1", "p3", "p2"]);
        await task("t5", "p1", "c2");
        await task("t6", "p5", "c1");

        await db.query(
            "INSERT INTO claims_notes (id, text) VALUES ('n1', 'one'), ('n2', 'two'), ('n3', 'three');"
        );
    });
});

describe("restrictions by claims", () => {
    it("does not restrict superusers", async () => {
        expect(ids(await sq.getAll(tenantId, { superuser: true }, "claims_companies"))).toEqual([
            "c1",
            "c2",
            "c3",
        ]);
        expect(ids(await sq.getAll(tenantId, { superuser: true }, "claims_docs"))).toEqual([
            "d1",
            "d2",
            "d3",
        ]);
    });

    it("compares a scalar field with the claim", async () => {
        const caller = as({ orgId: "a" });

        expect(ids(await sq.getAll(tenantId, caller, "claims_companies"))).toEqual(["c1", "c3"]);
        expect(await sq.getById(tenantId, caller, "claims_companies", "c1")).toEqual({
            id: "c1",
            companyName: "Acme",
            orgId: "a",
        });
        // exists, but is not accessible
        expect(await sq.getById(tenantId, caller, "claims_companies", "c2")).toBeNull();
    });

    it("matches a scalar field with any value of an array claim", async () => {
        expect(
            ids(await sq.getAll(tenantId, as({ orgId: ["a", "b"] }), "claims_companies"))
        ).toEqual(["c1", "c2", "c3"]);
        expect(
            ids(await sq.getAll(tenantId, as({ orgId: ["b", "x"] }), "claims_companies"))
        ).toEqual(["c2"]);
    });

    it("finds a value of the claim in an array field, for a scalar and for an array claim", async () => {
        const read = async (claims: Record<string, unknown>) =>
            ids(await sq.getAll(tenantId, as(claims), "claims_projects"));

        // the claim is looked up by its path
        expect(await read({ org: { ids: "a" } })).toEqual(["p1", "p3", "p4"]);
        expect(await read({ org: { ids: "c" } })).toEqual(["p2"]);
        expect(await read({ org: { ids: ["b", "c"] } })).toEqual(["p2", "p3"]);
        expect(await read({ org: { ids: ["a", "b", "c"] } })).toEqual(["p1", "p2", "p3", "p4"]);
    });

    it("matches no row if the claim is missing or not usable", async () => {
        for (const claims of [
            undefined,
            {},
            { orgId: [] },
            { orgId: null },
            { orgId: 5 }, // wrong type for an ID
            { orgId: { nested: "a" } },
            { orgId: [{ id: "a" }] },
            // the path ends in an object, or leads through an array or a value
            { org: "a" },
        ]) {
            expect(await sq.getAll(tenantId, as(claims), "claims_companies")).toEqual([]);
        }

        for (const claims of [
            { org: { ids: [] } },
            { org: [{ ids: "a" }] },
            { org: { id: "a" } },
        ]) {
            expect(await sq.getAll(tenantId, as(claims), "claims_projects")).toEqual([]);
        }
        // not by accident through the prototype
        expect(await sq.getAll(tenantId, as({}), "claims_companies")).toEqual([]);
        expect(
            await sq.getAll(tenantId, as({ org: { constructor: "a" } }), "claims_projects")
        ).toEqual([]);
    });

    it("needs both restrictions to match, and a claim of the type of the field", async () => {
        const read = async (claims: Record<string, unknown>) =>
            ids(await sq.getAll(tenantId, as(claims), "claims_docs"));

        expect(await read({ orgId: "a", level: 1 })).toEqual(["d1"]);
        expect(await read({ orgId: ["a", "b"], level: [1, 2] })).toEqual(["d1", "d2", "d3"]);
        expect(await read({ orgId: "a" })).toEqual([]);
        expect(await read({ level: 1 })).toEqual([]);
        // "1" is not the number 1, and must not fail in the database either
        expect(await read({ orgId: "a", level: "1" })).toEqual([]);
        expect(await read({ orgId: "a", level: "x" })).toEqual([]);
    });

    it("can restrict by the id", async () => {
        expect(
            ids(await sq.getAll(tenantId, as({ noteIds: ["n1", "n3"] }), "claims_notes"))
        ).toEqual(["n1", "n3"]);
        expect(await sq.getById(tenantId, as({ noteIds: "n1" }), "claims_notes", "n2")).toBeNull();
    });

    it("applies to filters, sorting, counts and every page", async () => {
        const caller = as({ orgId: "a" });

        // a filter can only narrow the rows down
        expect(
            await sq.getAll(tenantId, caller, "claims_companies", {
                filter: { orgId: { eq: "b" } },
            })
        ).toEqual([]);

        const first = await sq.getPaginated(tenantId, caller, "claims_companies", {
            sort: [{ field: "orgId", direction: "desc" }],
            pagination: { perPage: 1 },
        });
        expect(first.pagination).toMatchObject({ total: 2, nextCursor: expect.any(String) });
        expect(ids(first.data)).toEqual(["c1"]);

        const second = await sq.getPaginated(tenantId, caller, "claims_companies", {
            sort: [{ field: "orgId", direction: "desc" }],
            pagination: { perPage: 1, after: first.pagination.nextCursor! },
        });
        expect(ids(second.data)).toEqual(["c3"]);
        expect(second.pagination).toMatchObject({ total: 2, nextCursor: null });

        const back = await sq.getPaginated(tenantId, caller, "claims_companies", {
            sort: [{ field: "orgId", direction: "desc" }],
            pagination: { perPage: 1, before: second.pagination.previousCursor! },
        });
        expect(ids(back.data)).toEqual(["c1"]);
    });

    it("applies to the reads of a command", async () => {
        await sq.command(tenantId, as({ orgId: "a" }), async ({ getById, getAll }) => {
            expect(await getById("claims_companies", "c2")).toBeNull();
            expect(ids(await getAll("claims_companies"))).toEqual(["c1", "c3"]);
        });
    });
});

describe("restrictions of included references", () => {
    const caller = as({ org: { ids: "a" }, orgId: "a" });

    it("includes the records which the caller may access", async () => {
        const project = await sq.getById(tenantId, caller, "claims_projects", "p1", {
            include: "company",
        });

        expect(project!.company).toEqual({ id: "c1", companyName: "Acme", orgId: "a" });
    });

    it("includes a reference which is not accessible as null if it is nullable or in an array", async () => {
        const project = await sq.getById(tenantId, caller, "claims_projects", "p4", {
            include: ["backup", "related"],
        });

        expect(project!.backup).toBeNull();
        expect(project!.related).toEqual([{ id: "c1", companyName: "Acme", orgId: "a" }, null]);
    });

    it("does not restrict the references of superusers", async () => {
        const project = await sq.getById(tenantId, { superuser: true }, "claims_projects", "p4", {
            include: "backup",
        });

        expect(project!.backup).toMatchObject({ id: "c2" });
    });

    it("treats a row with a required reference which is not accessible as not found", async () => {
        // p3 itself can be read, but its company c2 not
        const options = { include: "company" } as const;

        expect(await sq.getById(tenantId, caller, "claims_projects", "p3", options)).toBeNull();
        expect(ids(await sq.getAll(tenantId, caller, "claims_projects", options))).toEqual([
            "p1",
            "p4",
        ]);
        // without the include, the reference is only an id
        expect((await sq.getById(tenantId, caller, "claims_projects", "p3"))!.company).toBe("c2");
        expect(ids(await sq.getAll(tenantId, caller, "claims_projects"))).toEqual([
            "p1",
            "p3",
            "p4",
        ]);
    });

    it("excludes such rows in the database, so that pages and totals are right", async () => {
        const options = { include: "company", pagination: { perPage: 1 } } as const;
        const first = await sq.getPaginated(tenantId, caller, "claims_projects", options);

        // p3, which is between p1 and p4, does not count
        expect(ids(first.data)).toEqual(["p1"]);
        expect(first.pagination).toMatchObject({ total: 2, nextCursor: expect.any(String) });

        const second = await sq.getPaginated(tenantId, caller, "claims_projects", {
            include: "company",
            pagination: { perPage: 1, after: first.pagination.nextCursor! },
        });
        expect(ids(second.data)).toEqual(["p4"]);
        expect(second.pagination).toMatchObject({ total: 2, nextCursor: null });

        const byNumber = await sq.getPaginated(tenantId, caller, "claims_projects", {
            include: "company",
            pagination: { perPage: 1, page: 2 },
        });
        expect(ids(byNumber.data)).toEqual(["p4"]);
    });

    it("follows required references of included records, also inside of objects", async () => {
        const read = async (include: "project" | "project.company" | "meta.owner" | string[]) =>
            ids(await sq.getAll(tenantId, caller, "claims_tasks", { include: include as never }));

        // p3 is accessible, its company is not. p2 and p5 are not accessible
        expect(await read("project")).toEqual(["t1", "t2", "t4", "t5"]);
        expect(await read("project.company")).toEqual(["t1", "t4", "t5"]);
        // c2 is not accessible
        expect(await read("meta.owner")).toEqual(["t1", "t2", "t3", "t4", "t6"]);
        expect(await read(["project.company", "meta.owner"])).toEqual(["t1", "t4"]);
        expect(ids(await sq.getAll(tenantId, caller, "claims_tasks"))).toEqual([
            "t1",
            "t2",
            "t3",
            "t4",
            "t5",
            "t6",
        ]);
    });

    it("replaces an included record by null if its own required reference is not accessible", async () => {
        const tasksOfCaller = await sq.getAll(tenantId, caller, "claims_tasks", {
            include: ["altProject.company", "others.company"],
        });
        const t4 = tasksOfCaller.find(({ id }) => id === "t4")!;

        // the rows stay: optional references and arrays do not exclude them
        expect(tasksOfCaller).toHaveLength(6);
        // p3 can be read, but not its company
        expect(t4.altProject).toBeNull();
        // p1 is complete, p3 has a company which is not accessible, p2 is not accessible
        expect(t4.others).toEqual([
            expect.objectContaining({ id: "p1", company: expect.objectContaining({ id: "c1" }) }),
            null,
            null,
        ]);
    });

    it("does not exclude rows for superusers", async () => {
        const project = await sq.getById(tenantId, root, "claims_projects", "p3", {
            include: "company",
        });

        expect(project!.company).toMatchObject({ id: "c2" });
    });

    it("keeps the error for a required reference which does not exist", async () => {
        const error = await sq
            .getById(tenantId, as({ org: { ids: "d" } }), "claims_projects", "p5", {
                include: "company",
            })
            .catch(e => e);

        expect(error).not.toBeInstanceOf(PermissionError);
        expect(error.message).toContain("Referenced record not found");
    });
});
