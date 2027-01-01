import { defineConfig } from "oxlint";
import { react } from "@caidant/oxlint-config";

export default defineConfig({
    extends: [react],
    // Oxlint only reads this from the config of the project
    options: { typeAware: true },
    rules: {
        // the types of a schema are inferred through constraints, which only work with any
        "typescript/no-explicit-any": "off",
        // what is passed around are functions of closures and not methods, they don't use `this`
        "typescript/unbound-method": "off",
        "eslint/no-restricted-imports": [
            "error",
            { patterns: [{ group: ["../*"], message: "Import it with @/ instead." }] },
        ],
    },
    overrides: [
        {
            files: ["**/*.test.ts"],
            // hooks are called in functions which only check their types and never run
            rules: { "react/rules-of-hooks": "off" },
        },
        {
            // stands in for the files which are generated into an app, they import relatively
            files: ["test/app/**"],
            rules: { "eslint/no-restricted-imports": "off" },
        },
    ],
});
