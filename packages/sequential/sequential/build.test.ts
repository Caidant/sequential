import { execFileSync } from "node:child_process";
import { globSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

// The other tests run the TypeScript sources. This one builds the package as `pnpm build` does and loads it with
// Node.js itself, as servers, agents and test runners of users do, without a bundler which hides broken imports.

const root = resolve(import.meta.dirname, "..");
// inside of the package, so that its dependencies are found
const target = join(root, "node_modules/.test-build");
const dist = join(target, "dist");

const load = `
const failed = [];
for (const file of JSON.parse(process.argv[1])) {
    await import(file).catch(error => failed.push(file + ": " + error.message));
}
console.log(JSON.stringify(failed));
process.exit(0);
`;

beforeAll(() => {
    rmSync(target, { recursive: true, force: true });
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "package.json"), JSON.stringify({ type: "module" }));

    for (const command of ["tsc", "tsc-alias"]) {
        execFileSync(
            join(root, "node_modules/.bin", command),
            ["-p", "tsconfig.build.json", "--outDir", dist],
            { cwd: root }
        );
    }
}, 60_000);

afterAll(() => rmSync(target, { recursive: true, force: true }));

it("loads every built file with Node.js, without a bundler", () => {
    const files = globSync("**/*.js", { cwd: dist }).map(file => join(dist, file));
    expect(files).toContain(join(dist, "index.js"));

    const output = execFileSync(
        process.execPath,
        ["--input-type=module", "-e", load, JSON.stringify(files)],
        { cwd: target, encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "" } }
    );
    expect(JSON.parse(output.trim().split("\n").at(-1)!)).toEqual([]);
});
