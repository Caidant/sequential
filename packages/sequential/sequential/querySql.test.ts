import { describe, expect, it } from "vitest";
import { compileQuerySql } from "./querySql";

describe("compileQuerySql", () => {
    it("numbers the params in the order of their first use, and reuses the number", () => {
        expect(compileQuerySql("SELECT 1 WHERE a = $first AND b = $second OR c = $first;")).toEqual(
            {
                text: "SELECT 1 WHERE a = $1 AND b = $2 OR c = $1;",
                names: ["first", "second"],
            }
        );
    });

    it("leaves sql without params alone", () => {
        expect(compileQuerySql("SELECT 1;")).toEqual({ text: "SELECT 1;", names: [] });
    });

    it("keeps casts and other characters around a param", () => {
        expect(compileQuerySql("SELECT ($a_1::int)+$b,($c);")).toEqual({
            text: "SELECT ($1::int)+$2,($3);",
            names: ["a_1", "b", "c"],
        });
    });

    it("ignores text in quotes and comments", () => {
        const sql = `SELECT '$text', 'it''s $text', "$column" -- $line
            /* $block /* $nested */ $block */ , $param;`;

        expect(compileQuerySql(sql)).toEqual({
            text: sql.replace("$param", "$1"),
            names: ["param"],
        });
    });

    it("leaves a lone dollar sign alone", () => {
        expect(compileQuerySql("SELECT $ + $;").text).toBe("SELECT $ + $;");
    });

    it("rejects what cannot be told from a named param", () => {
        expect(() => compileQuerySql("SELECT $1;")).toThrow("positional params");
        expect(() => compileQuerySql("SELECT $$text$$;")).toThrow("dollar-quoted");
        expect(() => compileQuerySql("SELECT $tag$text$tag$;")).toThrow("dollar-quoted");
    });
});
