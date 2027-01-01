import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "@/sequential/db/migration";
import { runInTransaction } from "@/sequential/db/postgres";
import { INVALIDATION_EVENT_NAME } from "@/sequential/gdpr/tracking";
import { storeSchema } from "@/sequential/persistence/schema";
import type { DeploymentSchema, Event, Projection } from "@/sequential/types";
import { ensureValidGdpr } from "./gdpr";
import { validateSchema } from "./schema";

const event = (gdpr?: Event["gdpr"]): Event => ({
    name: "Renamed",
    payloadFields: { userId: "ID", title: "String", name: "String", age: "Int|Null" },
    gdpr,
});
const marked = event({ name: { owner: "userId", fallback: "" } });

const projection = (overrides: Partial<Projection> = {}): Projection => ({
    name: "users",
    dataTableName: "gdpr_validate_users",
    fields: {
        name: "String",
        age: "Int|Null",
        tags: { elementType: "String" },
        address: { data: { city: "String" } },
    },
    upsert: { Renamed: "userId" },
    gdpr: { name: "Deleted" },
    logic: () => ({}),
    ...overrides,
});

const validate = (events: Event[], projections: Projection[]) => () =>
    ensureValidGdpr({ events, projections });

describe("ensureValidGdpr", () => {
    it("accepts a schema without any gdpr settings", () => {
        expect(validate([event()], [projection({ gdpr: undefined })])).not.toThrow();
    });

    it("accepts gdpr events with a projection which has gdpr settings", () => {
        expect(validate([marked], [projection()])).not.toThrow();
    });

    it.each([undefined, {}])("rejects a projection with gdpr events and the settings %o", gdpr => {
        expect(validate([marked], [projection({ gdpr })])).toThrow(
            "projection 'users' uses the event 'Renamed' which has gdpr fields, but has no gdpr setting"
        );
    });

    it("rejects a projection without settings, even if another one has them", () => {
        const other = projection({ name: "teams", gdpr: undefined, upsert: { Renamed: "title" } });

        expect(validate([marked], [projection(), other])).toThrow("projection 'teams' uses");
    });

    it("rejects a projection which only deletes by a gdpr event and has no settings", () => {
        const other = projection({
            name: "teams",
            gdpr: undefined,
            upsert: {},
            delete: { Renamed: "userId" },
        });

        expect(validate([marked], [projection(), other])).toThrow("projection 'teams' uses");
    });

    it("rejects a gdpr setting for an unknown projection field", () => {
        expect(validate([marked], [projection({ gdpr: { nope: "" } })])).toThrow(
            "unknown field 'nope'"
        );
    });

    it.each<[string, unknown]>([
        ["name", null],
        ["name", 5],
        ["age", "old"],
        ["age", 1.5],
        ["tags", [1]],
        ["tags", "none"],
        ["address", { city: null }],
    ])("rejects the fallback of %s being %o", (field, fallback) => {
        expect(validate([marked], [projection({ gdpr: { [field]: fallback } })])).toThrow(
            "does not match the type of the field"
        );
    });

    it.each<[string, unknown]>([
        ["age", null],
        ["age", 0],
        ["tags", []],
        ["address", { city: "" }],
    ])("accepts the fallback of %s being %o", (field, fallback) => {
        expect(validate([marked], [projection({ gdpr: { [field]: fallback } })])).not.toThrow();
    });

    it("rejects a gdpr setting for an unknown event field", () => {
        expect(
            validate([event({ nope: { owner: "userId", fallback: "" } })], [projection()])
        ).toThrow("unknown field 'nope'");
    });

    it.each(["nope", "title"])("rejects the owner '%s'", owner => {
        expect(validate([event({ name: { owner, fallback: "" } })], [projection()])).toThrow(
            "the owner has to be a field of the type 'ID'"
        );
    });

    it("rejects an owner which is personal data itself", () => {
        expect(
            validate([event({ userId: { owner: "userId", fallback: "" } })], [projection()])
        ).toThrow("an owner cannot be a gdpr field itself");
    });

    it("rejects an event fallback of another type", () => {
        expect(
            validate([event({ name: { owner: "userId", fallback: 5 } })], [projection()])
        ).toThrow("does not match the type of the field");
    });

    it("rejects personal data which no projection maps by its owner", () => {
        expect(validate([marked], [projection({ upsert: { Renamed: "title" } })])).toThrow(
            "it could never be invalidated"
        );
    });

    it("rejects an event with the reserved name", () => {
        expect(validate([{ ...event(), name: INVALIDATION_EVENT_NAME }], [])).toThrow("reserved");
    });
});

describe("validateSchema with gdpr", () => {
    const deploymentId = "test-gdpr-validate";
    const deployed: DeploymentSchema = { events: [marked], projections: [projection()] };

    const validateAgainstDeployed = (schema: DeploymentSchema) =>
        runInTransaction("sequential", async db => {
            await storeSchema(db, deployed, deploymentId, "");
            await validateSchema(db, schema);
        });

    beforeAll(migrate);

    afterEach(() =>
        runInTransaction("sequential", db =>
            db.query("DELETE FROM deployment WHERE id = $1;", [deploymentId])
        )
    );

    const moreFields = event({
        name: { owner: "userId", fallback: "" },
        age: { owner: "userId", fallback: null },
    });

    it("validates the gdpr settings", async () => {
        await expect(
            validateAgainstDeployed({
                events: [marked],
                projections: [projection({ gdpr: undefined })],
            })
        ).rejects.toThrow("has no gdpr setting");
    });

    it("accepts unchanged settings for the same table", async () => {
        await expect(validateAgainstDeployed(deployed)).resolves.toBeUndefined();
    });

    it.each<[string, DeploymentSchema]>([
        [
            "another fallback",
            { events: [marked], projections: [projection({ gdpr: { name: "Gone" } })] },
        ],
        [
            "another gdpr field",
            {
                events: [marked],
                projections: [projection({ gdpr: { name: "Deleted", age: null } })],
            },
        ],
        ["a newly marked event field", { events: [moreFields], projections: [projection()] }],
    ])("needs a new table for %s", async (_, schema) => {
        await expect(validateAgainstDeployed(schema)).rejects.toThrow(
            "its gdpr settings or the ones of its events changed"
        );
    });

    it("accepts changed settings with a new table", async () => {
        await expect(
            validateAgainstDeployed({
                events: [moreFields],
                projections: [projection({ dataTableName: "gdpr_validate_users_v2" })],
            })
        ).resolves.toBeUndefined();
    });
});
