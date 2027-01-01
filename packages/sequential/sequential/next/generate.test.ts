import {
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GENERATED_DIR, writeGeneratedFiles } from "./generate";

let dir: string;

const write = (path: string, content = "export const sq = {};") => {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), content);
};
const read = (appDir: string, file: string) =>
    readFileSync(join(dir, appDir, GENERATED_DIR, file), "utf8");

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "with-sequential-"));
});

afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
});

describe("writeGeneratedFiles", () => {
    it("writes the routes and the workflow, importing the module of the project", () => {
        write("sequential.ts");

        writeGeneratedFiles(dir, { sequential: "./sequential" });

        expect(read("app", "event/route.ts")).toContain(
            `import { sq } from "../../../../sequential";`
        );
        expect(read("app", "event/route.ts")).toContain("sq.schema.handleEventWebhook(request)");
        expect(read("app", "subscribe/route.ts")).toContain(
            `import { sq } from "../../../../sequential";`
        );
        expect(read("app", "subscribe/route.ts")).toContain(`sq.handleSubscription(request);`);
        expect(read("app", "deploy/route.ts")).toContain(
            "sq.schema.handleDeploy(request, applyEvents)"
        );
        expect(read("app", "deploy/route.ts")).toContain(`from "../applyEvents"`);
        expect(read("app", "promote/route.ts")).toContain("sq.schema.handlePromote(request)");
        expect(read("app", "rollback/route.ts")).toContain("sq.schema.handleRollback(request)");
        // Vercel Cron sends GET requests
        expect(read("app", "cleanup/route.ts")).toContain(
            "export const GET = (request: Request) => sq.schema.handleCleanup(request);"
        );
        expect(read("app", "cleanup/route.ts")).toContain("export const POST = GET;");
        expect(read("app", "archive/route.ts")).toContain(
            "export const GET = (request: Request) => sq.schema.handleArchive(request);"
        );
        expect(read("app", "archive/route.ts")).toContain("export const POST = GET;");
        expect(read("app", "cleanup-files/route.ts")).toContain(
            "export const GET = (request: Request) => sq.schema.handleFileCleanup(request);"
        );
        const files = read("app", "files/[...path]/route.ts");
        expect(files).toContain(`import { sq } from "../../../../../sequential";`);
        expect(files).toContain("sq.handleFiles(request)");
        expect(files).toContain("export const PUT = GET;");
        const workflow = read("app", "applyEvents.ts");
        expect(workflow).toContain(`await import("../../../sequential")`);
        expect(workflow).toContain('"use workflow"');
        expect(workflow).toContain('"use step"');
        // not committed, as they are written again on every start
        expect(read("app", ".gitignore")).toBe("*\n");
    });

    it("uses src/app if the project has it", () => {
        write("src/sequential/index.ts");
        mkdirSync(join(dir, "src/app"));

        writeGeneratedFiles(dir, { sequential: "src/sequential" });

        expect(read("src/app", "event/route.ts")).toContain(`"../../../../sequential"`);
        expect(readdirSync(dir)).toEqual(["src"]);
    });

    it("finds modules with other extensions, which are left out of the import", () => {
        write("lib/sequential.mts");

        writeGeneratedFiles(dir, { sequential: "./lib/sequential.mts" });

        expect(read("app", "event/route.ts")).toContain(`"../../../../lib/sequential"`);
    });

    it("leaves files which did not change alone, and fixes the ones which did", () => {
        write("sequential.ts");
        writeGeneratedFiles(dir, { sequential: "./sequential" });
        const file = join(dir, "app", GENERATED_DIR, "event/route.ts");
        const past = new Date("2020-01-01");
        utimesSync(file, past, past);

        writeGeneratedFiles(dir, { sequential: "./sequential" });
        expect(statSync(file).mtime).toEqual(past);

        writeFileSync(file, "edited");
        writeGeneratedFiles(dir, { sequential: "./sequential" });
        expect(read("app", "event/route.ts")).toContain("handleEventWebhook");
    });

    it("fails with a clear message if the module does not exist", () => {
        expect(() => writeGeneratedFiles(dir, { sequential: "./missing" })).toThrow(
            "the module './missing' does not exist"
        );
        expect(readdirSync(dir)).toEqual([]);
    });
});
