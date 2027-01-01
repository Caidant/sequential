// what an entry point loads: the schema is loaded in the sandbox of workflows, which has no node
// modules, and the client is loaded in browsers
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(__dirname, "..");

/** the files and packages which an entry point loads statically */
function staticImportsOf(entry: string) {
    const files = new Set<string>();
    const packages = new Set<string>();

    const visit = (file: string) => {
        if (files.has(file)) {
            return;
        }
        files.add(file);

        // without template literals: code which is generated contains imports
        const source = readFileSync(join(root, file), "utf8").replace(/`(?:\\.|[^`\\])*`/g, "``");
        const statements = source.matchAll(
            /^(?:import|export)\s+(?!type\b)(?:[^;]*?\sfrom\s+)?"([^"]+)";/gm
        );

        for (const [, specifier] of statements) {
            if (specifier!.startsWith(".")) {
                visit(`${join(dirname(file), specifier!.replace(/\.ts$/, ""))}.ts`);
            } else if (specifier!.startsWith("@/")) {
                visit(`${specifier!.slice(2)}.ts`);
            } else {
                packages.add(specifier!);
            }
        }
    };

    visit(entry);
    return { files: [...files].sort(), packages: [...packages].sort() };
}

describe("entry points", () => {
    it("the root loads no packages and no node modules statically", () => {
        const { packages, files } = staticImportsOf("index.ts");

        expect(packages).toEqual(["@caidant/sequential"]);
        expect(files.filter(file => file.startsWith("server/"))).toEqual([]);
    });

    it("the client loads react and nothing of the server", () => {
        const { packages, files } = staticImportsOf("react.ts");

        expect(packages).toEqual(["react"]);
        expect(files).toEqual([
            "react.ts",
            "react/client.ts",
            "react/hooks.ts",
            "shared/errors.ts",
        ]);
    });

    it("the config of Next.js loads nothing but node modules", () => {
        const { packages } = staticImportsOf("next.ts");

        expect(packages).toEqual(["node:fs", "node:path"]);
    });

    it("the providers load nothing", () => {
        expect(staticImportsOf("providers.ts").packages).toEqual([]);
    });
});
