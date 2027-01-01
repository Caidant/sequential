import { describe, expect, expectTypeOf, it } from "vitest";
import { projectionDataById } from "@/sequential/data";
import { defineEvent, defineProjection, defineQuery } from "./define";

describe("types", () => {
    it("just a test that shows the types are enforcing a proper structure", async () => {
        const event = defineEvent({
            name: "asdf",
            payloadFields: {
                asd: "Boolean|Undefined",
                ss: "Boolean|Null",
            },
        });

        const event2 = defineEvent({
            name: "asdf2",
            payloadFields: {
                asd2: "Boolean|Undefined",
            },
        });

        const projection = defineProjection([event, event2], {
            name: "test123",
            dataTableName: "test_table",
            fields: {
                asd: "Boolean|Null",
                x: {
                    data: {
                        f1: "String",
                    },
                },
                y: {
                    elementType: {
                        data: {
                            gg: "Int|Null",
                        },
                    },
                },
                z: {
                    projection: "test123",
                },
                f: {
                    elementType: {
                        projection: "test123",
                    },
                },
            },
            index: ["asd", "z", "f"],
            upsert: {
                asdf: "asd",
            },
            delete: {
                asdf2: "asd2",
            },
            logic: () => {
                return {
                    asd: false,
                    f: [],

                    x: {
                        f1: "Test",
                    },
                    y: [],
                    z: "test123",
                };
            },
        });

        const q = defineQuery([projection], {
            name: "test_query",
            projections: ["test123"],
            sql: "WITH test_cte AS (SELECT * FROM test_table) SELECT * FROM test_cte LEFT JOIN test_table AS t ON t.a = t.b;",
        });

        expect(q.name).toBe("test_query");

        const data = await projectionDataById(
            {
                events: [event, event2],
                projections: [projection],
            },
            "",
            { superuser: true },
            "test123",
            "",
            {
                filter: {
                    f: {},
                },
                include: "f",
                metadata: "none",
            }
        );

        console.log(data);

        expect(true).toBe(true);
    });
});

describe("gdpr types", () => {
    it("checks the fields, owners and fallbacks", () => {
        const payloadFields = {
            userId: "ID",
            name: "String",
            tags: { elementType: "String" },
        } as const;

        const event = defineEvent({
            name: "Renamed",
            payloadFields,
            gdpr: {
                name: { owner: "userId", fallback: "" },
                tags: { owner: "userId", fallback: [] },
            },
        });

        defineEvent({
            name: "WrongFallback",
            payloadFields,
            gdpr: {
                // @ts-expect-error the field is a string
                name: { owner: "userId", fallback: 5 },
            },
        });

        defineEvent({
            name: "WrongOwner",
            payloadFields,
            gdpr: {
                // @ts-expect-error tags is no ID
                name: { owner: "tags", fallback: "" },
            },
        });

        defineEvent({
            name: "UnknownField",
            payloadFields,
            gdpr: {
                // @ts-expect-error the event has no such field
                nope: { owner: "userId", fallback: "" },
            },
        });

        defineProjection([event], {
            name: "users",
            dataTableName: "users",
            fields: { name: "String", age: "Int|Null" },
            upsert: { Renamed: "userId" },
            gdpr: { name: "Deleted", age: null },
            permissions: { invalidate: ["gdpr"] },
            logic: () => ({ name: "", age: null }),
        });

        defineProjection([event], {
            name: "users",
            dataTableName: "users",
            fields: { name: "String" },
            upsert: { Renamed: "userId" },
            gdpr: {
                // @ts-expect-error the field is not nullable
                name: null,
            },
            logic: () => ({ name: "" }),
        });
    });

    it("types the payload in logic with the values of the fields, not their definitions", () => {
        const scored = defineEvent({
            name: "Scored",
            payloadFields: {
                playerId: "ID",
                points: "Int",
                comment: "String|Null",
                tags: { elementType: "String" },
            },
        });

        defineProjection([scored], {
            name: "players",
            dataTableName: "players",
            fields: { total: "Int", lastComment: "String|Null", tagCount: "Int" },
            upsert: { Scored: "playerId" },
            logic: (event, current) => {
                const { points, comment, tags } = event.payloadFields;

                expectTypeOf(points).toEqualTypeOf<number>();
                expectTypeOf(comment).toEqualTypeOf<string | null>();
                expectTypeOf(tags).toEqualTypeOf<string[]>();

                return {
                    total: (current?.total ?? 0) + points,
                    lastComment: comment,
                    tagCount: tags.length,
                };
            },
        });

        expect(true).toBe(true);
    });
});
