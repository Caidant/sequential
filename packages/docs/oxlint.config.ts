import { defineConfig } from "oxlint";
import { next } from "@caidant/oxlint-config";

export default defineConfig({
    extends: [next],
    // Oxlint only reads this from the config of the project
    options: { typeAware: true },
});
