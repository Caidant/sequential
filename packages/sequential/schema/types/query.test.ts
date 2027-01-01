import { describe, expect, it } from "vitest";
import { defineEvent, defineProjection, defineQuery } from "@/index";

const event = defineEvent({ name: "TypeEvent", payloadFields: { id: "ID" } });
const things = defineProjection([event], {
    name: "things",
    dataTableName: "things",
    fields: { rank: "Int" },
    upsert: { TypeEvent: "id" },
    logic: () => ({ rank: 1 }),
});

// only checked by the compiler: what the types accept and reject in a query
describe("query types", () => {
    it("check the sql, its params and the restrictions", () => {
        const types = () => {
            defineQuery([things], {
                name: "valid",
                projections: ["things"],
                // text in quotes is not a param, a param can be used several times
                sql: "SELECT '$text', 'it''s $x' FROM things WHERE rank > $min::int AND rank < $max AND rank <> $min;",
                params: { min: "Int", max: "Int" },
            });

            defineQuery([things], {
                name: "noParams",
                projections: ["things"],
                sql: "SELECT id FROM things WHERE rank > 5 AND id <> '$0';",
            });

            defineQuery([things], {
                name: "restricted",
                projections: ["things"],
                sql: "SELECT id, rank FROM things;",
                result: { id: "ID", rank: "Int" },
                permissions: { read: ["a"], restrict: [{ claim: "x", matchesField: "rank" }] },
            });

            defineQuery([things], {
                name: "sorted",
                projections: ["things"],
                sql: "SELECT id, rank FROM things;",
                result: { id: "ID", rank: "Int" },
                sort: [{ field: "rank", direction: "desc" }, { field: "id" }],
            });

            defineQuery([things], {
                name: "badSort",
                projections: ["things"],
                sql: "SELECT id, rank FROM things;",
                result: { id: "ID", rank: "Int" },
                // @ts-expect-error not a column of the result
                sort: [{ field: "other" }],
            });

            defineQuery([things], {
                name: "sortWithoutResult",
                projections: ["things"],
                sql: "SELECT id, rank FROM things;",
                // @ts-expect-error there are no declared columns to sort by
                sort: [{ field: "id" }],
            });

            defineQuery([things], {
                name: "table",
                projections: ["things"],
                // @ts-expect-error a table which is not selected
                sql: "SELECT id FROM other;",
            });

            defineQuery([things], {
                name: "undeclared",
                projections: ["things"],
                // @ts-expect-error a typo in the placeholder
                sql: "SELECT id FROM things WHERE rank > $mni;",
                params: { min: "Int" },
            });

            defineQuery([things], {
                name: "undeclared2",
                projections: ["things"],
                // @ts-expect-error there are no params at all
                sql: "SELECT id FROM things WHERE rank > $min;",
            });

            defineQuery([things], {
                name: "unused",
                projections: ["things"],
                // @ts-expect-error the param is not used
                sql: "SELECT id FROM things;",
                params: { min: "Int" },
            });

            defineQuery([things], {
                name: "badRestriction",
                projections: ["things"],
                sql: "SELECT id, rank FROM things;",
                result: { id: "ID", rank: "Int" },
                // @ts-expect-error not a column of the result
                permissions: { restrict: [{ claim: "x", matchesField: "other" }] },
            });

            defineQuery([things], {
                name: "restrictionWithoutResult",
                projections: ["things"],
                sql: "SELECT id, rank FROM things;",
                // @ts-expect-error there are no declared columns to match
                permissions: { restrict: [{ claim: "x", matchesField: "rank" }] },
            });
        };

        expect(types).toBeTypeOf("function");
    });
});
