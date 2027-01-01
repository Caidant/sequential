import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { newAuthReact } from "@/react";

// The docs are shipped with the package and are the docs site. These fail if a change to the
// package is not reflected in them, or if they break.

const root = resolve(import.meta.dirname, "..");
const docsDir = join(root, "docs");
const read = (path: string) => readFileSync(path, "utf8");

const pages = readdirSync(docsDir)
    .filter(file => file.endsWith(".md"))
    .map(file => ({ file, content: read(join(docsDir, file)) }));
const allDocs = pages.map(page => page.content).join("\n");
const page = (file: string) => read(join(docsDir, file));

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

/** the first capture of every match in a source file, to know what has to be documented */
const namesIn = (file: string, pattern: RegExp) => {
    const names = [...read(join(root, file)).matchAll(pattern)].map(match => match[1]!);
    if (!names.length) {
        throw new Error(`nothing matched ${pattern} in ${file}`);
    }

    return names;
};

describe("docs", () => {
    it("are part of the npm package, with the changelog", () => {
        const { files } = JSON.parse(read(join(root, "package.json"))) as { files: string[] };

        expect(files).toContain("docs");
        expect(files).toContain("CHANGELOG.md");
        expect(read(join(root, "CHANGELOG.md"))).toMatch(/^\d+\.\d+\.\d+( \(unreleased\))?\n=+\n/);
    });

    // else apps with both packages cannot update sequential. The changelog has the next version first
    it("allow the current version of sequential as peer", () => {
        const { peerDependencies } = JSON.parse(read(join(root, "package.json"))) as {
            peerDependencies: Record<string, string>;
        };
        const changelog = read(join(root, "../sequential/CHANGELOG.md"));
        const [, major, minor] = /^(\d+)\.(\d+)\./.exec(changelog)!;
        const line = major === "0" ? `^0.${minor}.0` : `^${major}.0.0`;

        expect(peerDependencies["@caidant/sequential"]!.split(" || ")).toContain(line);
    });

    it.each(pages)("$file has a title, a description and a highlight decision", ({ content }) => {
        expect(content).toMatch(
            /^---\ntitle: .+\ndescription: .+\nhighlight:(?: false|\n {2}title: ".+"\n {2}text: ".+")\n---\n/
        );
    });

    it("lists every page in the sidebar, and nothing else", () => {
        const meta = JSON.parse(page("meta.json")) as { pages: string[] };
        const listed = meta.pages.filter(entry => !entry.startsWith("---"));

        expect(listed.sort()).toEqual(pages.map(({ file }) => file.replace(/\.md$/, "")).sort());
    });

    it.each([...pages.map(({ file }) => ({ file: `docs/${file}` })), { file: "README.md" }])(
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

    it("say that no environment variables are read, which is true", () => {
        for (const file of ["installation.md", "configuration.md"]) {
            expect(page(file)).toContain("The package reads no environment variables");
        }

        const sources = ["schema", "server", "shared", "react", "next"].flatMap(dir =>
            readdirSync(join(root, dir))
                .filter(file => file.endsWith(".ts") && !file.endsWith(".test.ts"))
                .map(file => join(dir, file))
        );
        const reading = [...sources, "index.ts", "server.ts", "react.ts", "next.ts"].filter(file =>
            /process\.env|import\.meta\.env/.test(read(join(root, file)))
        );

        expect(reading).toEqual([]);
    });

    const options = namesIn("server/options.ts", /^ {4}(\w+)\??:/gm);
    const serverOptions = read(join(root, "server/options.ts")).split(
        "interface AuthServerOptions"
    )[1]!;

    it.each(options.filter(name => new RegExp(`^ {4}${name}\\??:`, "m").test(serverOptions)))(
        "document the option %s",
        name => {
            expect(page("configuration.md")).toContain(`\`${name}\``);
        }
    );

    it.each(namesIn("server/server.ts", /^ {4}"((?:GET|POST) [^"]+)":/gm))(
        "document the endpoint %s",
        endpoint => {
            expect(page("http-api.md")).toContain(`| \`${endpoint}\``);
        }
    );

    it.each(namesIn("shared/errors.ts", /^ {4}(\w+): \{ status:/gm))(
        "document the error code %s",
        code => {
            expect(page("http-api.md")).toContain(`| \`${code}\``);
        }
    );

    it.each(namesIn("server/options.ts", /type: "(\w+)";/g))("document the email %s", type => {
        expect(page("emails.md")).toContain(`| \`${type}\``);
    });

    it.each(Object.keys(newAuthReact()).filter(key => key.startsWith("use")))(
        "document the hook %s",
        hook => {
            expect(page("react.md")).toContain(`\`${hook}\``);
        }
    );

    const admin = read(join(root, "server.ts")).split("interface AuthAdmin")[1]!.split("\n}\n")[0]!;

    it.each([...admin.matchAll(/^ {4}(\w+)\(/gm)].map(match => match[1]!))(
        "document admin.%s",
        method => {
            expect(allDocs).toMatch(new RegExp(`(?:admin\\.|\`)${method}\\(`));
        }
    );
});
