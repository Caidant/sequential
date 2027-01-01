import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { newSequential } from "@/index";
import { generatedFiles } from "@/sequential/next/generate";

// The docs are shipped with the package and are the docs site. These fail if a change to the
// framework is not reflected in them, or if they break.

const root = resolve(import.meta.dirname, "..");
const docsDir = join(root, "docs");
const read = (path: string) => readFileSync(path, "utf8");

const pages = readdirSync(docsDir)
    .filter(file => file.endsWith(".md"))
    .map(file => ({ file, content: read(join(docsDir, file)) }));
const allDocs = pages.map(page => page.content).join("\n");

const withoutCode = (markdown: string) =>
    markdown.replace(/^( *)```[\s\S]*?^\1```/gm, "").replace(/`[^`\n]*`/g, "code");

/** the anchors of the headings, as github and fumadocs create them */
const anchorsOf = (markdown: string) =>
    [...markdown.replace(/^( *)```[\s\S]*?^\1```/gm, "").matchAll(/^#{2,6} (.+)$/gm)].map(match =>
        match[1]!
            .toLowerCase()
            .replace(/[^\p{L}\p{N} _-]/gu, "")
            .replace(/ /g, "-")
    );

describe("docs", () => {
    it("are part of the npm package", () => {
        expect(JSON.parse(read(join(root, "package.json"))).files).toContain("docs");
    });

    // Next.js loads `next.config.ts`, which imports the package, with `require`
    it("can be loaded with require, as every entry point has a default condition", () => {
        const { exports } = JSON.parse(read(join(root, "package.json"))) as {
            exports: Record<string, { import: string; default?: string }>;
        };

        for (const [entry, conditions] of Object.entries(exports)) {
            expect(conditions.default, entry).toBe(conditions.import);
        }
    });

    it("ship with the changelog", () => {
        expect(JSON.parse(read(join(root, "package.json"))).files).toContain("CHANGELOG.md");
        expect(read(join(root, "CHANGELOG.md"))).toMatch(/^\d+\.\d+\.\d+( \(unreleased\))?\n=+\n/);
    });

    it.each(pages)("$file has a title and a description", ({ content }) => {
        expect(content).toMatch(/^---\ntitle: .+\ndescription: .+\n/);
    });

    // the start page of the docs site advertises the pages with a highlight
    it.each(pages)("$file decides whether it is a highlight of the start page", ({ content }) => {
        expect(content).toMatch(
            /^---\ntitle: .+\ndescription: .+\nhighlight:(?: false|\n {2}title: ".+"\n {2}text: ".+")\n---\n/
        );
    });

    it("lists every page in the sidebar, and nothing else", () => {
        const meta = JSON.parse(read(join(docsDir, "meta.json"))) as { pages: string[] };
        const listed = meta.pages.filter(page => !page.startsWith("---"));

        expect(listed.sort()).toEqual(pages.map(page => page.file.replace(/\.md$/, "")).sort());
    });

    it.each([...pages.map(page => ({ file: `docs/${page.file}` })), { file: "README.md" }])(
        "$file has no broken links",
        ({ file }) => {
            const path = join(root, file);
            const links = [...withoutCode(read(path)).matchAll(/\]\(([^)\s]+)\)/g)]
                .map(match => match[1]!)
                .filter(link => !/^https?:/.test(link));

            const broken = links.filter(link => {
                const [target, anchor] = link.split("#");

                try {
                    const content = read(target ? resolve(path, "..", target) : path);
                    return anchor !== undefined && !anchorsOf(content).includes(anchor);
                } catch {
                    return true;
                }
            });

            expect(broken).toEqual([]);
        }
    );

    const sq = newSequential([], [], []);
    const methods = [
        ...Object.keys(sq)
            .filter(key => key !== "schema" && !key.startsWith("$"))
            .map(key => `sq.${key}`),
        ...Object.keys(sq.schema).map(key => `sq.schema.${key}`),
    ];

    it.each(methods)("document %s", method => {
        expect(allDocs).toContain(method);
    });

    const configKeys = [
        ...new Set(
            [...read(join(root, "sequential/configTypes.ts")).matchAll(/^\s+(\w+)\??:/gm)].map(
                match => match[1]!
            )
        ),
    ];

    it.each(configKeys)("document the setting %s", key => {
        expect(allDocs).toMatch(new RegExp(`\\b${key}\\b`));
    });

    const routes = [
        ...new Set(
            Object.keys(generatedFiles("/app", "/app/app", { sequential: "./sequential" }))
                .filter(file => file !== ".gitignore")
                .map(file => file.split("/")[0]!)
        ),
    ];

    it.each(routes)("document the generated %s", route => {
        expect(read(join(docsDir, "installation.md"))).toContain(`\`${route}\``);
    });
});
