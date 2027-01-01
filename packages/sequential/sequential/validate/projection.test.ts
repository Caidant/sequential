import { beforeAll, describe, expect, it } from "vitest";
import type { ProjectionField } from "@/schema/types/projection";
import { migrate } from "@/sequential/db/migration";
import { runInTransaction } from "@/sequential/db/postgres";
import { storeSchema } from "@/sequential/persistence/schema";
import type { DeploymentSchema, Projection } from "@/sequential/types";
import { validateSchema } from "./schema";

type Fields = Record<string, ProjectionField<string>>;

const fields: Fields = {
    title: "String",
    rank: "Int",
    owner: { projection: "valid_fields" },
    address: { nullable: true, data: { city: "String", zip: "Int" } },
    items: { elementType: { data: { price: "Int" } } },
};

// the same logic for all of them, so that only the fields differ
const logic = () => ({});

const schema = (
    projectionFields: Fields,
    overrides: Partial<Projection> = {}
): DeploymentSchema => ({
    events: [],
    projections: [
        {
            name: "valid_fields",
            dataTableName: "valid_fields",
            fields: projectionFields,
            upsert: {},
            logic,
            ...overrides,
        },
    ],
});

const rollbackError = new Error("rollback");

/** validates against a stored deployment, without keeping anything */
async function validate(next: DeploymentSchema, promoted = true) {
    await runInTransaction("sequential", async db => {
        await db.query("DELETE FROM deployment;");
        await storeSchema(db, schema(fields), "valid-fields", "");
        await db.query("UPDATE deployment SET promoted = $1;", [promoted]);

        await validateSchema(db, next);
        throw rollbackError;
    }).catch(error => {
        if (error !== rollbackError) {
            throw error;
        }
    });
}

const { rank: _rank, ...withoutRank } = fields;

const changes: [string, Fields][] = [
    ["an added field", { ...fields, done: "Boolean" }],
    ["an added nullable field", { ...fields, done: "Boolean|Null" }],
    ["a removed field", withoutRank],
    ["a renamed field", { ...withoutRank, position: "Int" }],
    ["a retyped field", { ...fields, rank: "String" }],
    ["a field which became nullable", { ...fields, rank: "Int|Null" }],
    ["a scalar which became a file", { ...fields, title: "File" }],
    ["a reference to another projection", { ...fields, owner: { projection: "other" } }],
    ["a reference which became nullable", { ...fields, owner: { ...owner(), nullable: true } }],
    [
        "an object which lost nullable",
        { ...fields, address: { data: { city: "String", zip: "Int" } } },
    ],
    [
        "an added nested field",
        {
            ...fields,
            address: { nullable: true, data: { city: "String", zip: "Int", street: "String" } },
        },
    ],
    [
        "a removed nested field",
        { ...fields, address: { nullable: true, data: { city: "String" } } },
    ],
    [
        "a retyped nested field",
        { ...fields, address: { nullable: true, data: { city: "String", zip: "String" } } },
    ],
    [
        "a retyped field in an array",
        { ...fields, items: { elementType: { data: { price: "Float" } } } },
    ],
    ["another element type", { ...fields, items: { elementType: "String" } }],
];

function owner() {
    return { projection: "valid_fields" };
}

describe("validation of changed projection fields", () => {
    beforeAll(migrate);

    describe.each(changes)("%s", (_name, changed) => {
        // the other projections of the schema are of no interest here
        const withOther = (next: DeploymentSchema): DeploymentSchema => ({
            ...next,
            projections: [
                ...next.projections,
                { name: "other", dataTableName: "other", fields: {}, upsert: {}, logic },
            ],
        });

        it("is rejected with the same table name", async () => {
            await expect(validate(withOther(schema(changed)))).rejects.toThrow(
                "please update the table name, the projection changed"
            );
        });

        it("is accepted with a new table name", async () => {
            await expect(
                validate(withOther(schema(changed, { dataTableName: "valid_fields_v2" })))
            ).resolves.toBeUndefined();
        });
    });

    it("is also checked against a deployment which is not promoted yet", async () => {
        await expect(validate(schema({ ...fields, done: "Boolean" }), false)).rejects.toThrow(
            "the projection changed"
        );
    });

    it("accepts unchanged fields", async () => {
        await expect(validate(schema(structuredClone(fields)))).resolves.toBeUndefined();
    });

    it("accepts fields and nested keys in another order", async () => {
        await expect(
            validate(
                schema({
                    items: { elementType: { data: { price: "Int" } } },
                    address: { data: { zip: "Int", city: "String" }, nullable: true },
                    owner: owner(),
                    rank: "Int",
                    title: "String",
                })
            )
        ).resolves.toBeUndefined();
    });

    it("accepts changed permissions with unchanged fields", async () => {
        await expect(
            validate(schema(fields, { permissions: { read: ["other"] } }))
        ).resolves.toBeUndefined();
    });
});
