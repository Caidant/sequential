import { llms, loader } from "fumadocs-core/source";
import { metaSchema, pageSchema } from "fumadocs-core/source/schema";
import { defineDocs } from "fumadocs-mdx/macro";
import { z } from "zod";
import { docsRoute } from "./shared";

const schema = pageSchema.extend({
    // shown as a feature on the start page, `false` for pages which are not worth advertising
    highlight: z.union([z.literal(false), z.object({ title: z.string(), text: z.string() })]),
});

// the docs are part of their package, as they are also shipped in its npm package
const sequentialDocs = defineDocs({
    dir: "../sequential/docs",
    docs: { schema },
    meta: { schema: metaSchema },
});

const authDocs = defineDocs({
    dir: "../auth/docs",
    docs: { schema },
    meta: { schema: metaSchema },
});

/**
 * The separate sections of the docs, in the order of the switcher in the sidebar. Each is mounted
 * as a root folder, which gives it its own sidebar. `folder` is also the URL prefix of its pages,
 * except for folders in parentheses, which are not part of URLs.
 */
export const sections = {
    sequential: {
        folder: "(sequential)",
        title: "Sequential",
        description: "The framework",
        repositoryDir: "packages/sequential/docs",
    },
    auth: {
        folder: "auth",
        title: "Auth",
        description: "Users, login and sessions",
        repositoryDir: "packages/auth/docs",
    },
};

const folders = Object.values(sections);

// See https://fumadocs.dev/docs/headless/source-api for more info
export const source = loader(
    {
        sequential: sequentialDocs.toFumadocsSource({ baseDir: sections.sequential.folder }),
        auth: authDocs.toFumadocsSource({ baseDir: sections.auth.folder }),
    },
    {
        baseUrl: docsRoute,
        pageTree: {
            transformers: [
                {
                    // set here, so that the meta.json of a package only has to list its pages
                    folder(node, path) {
                        const section = folders.find(section => section.folder === path);
                        if (!section) {
                            return node;
                        }
                        return {
                            ...node,
                            root: true,
                            name: section.title,
                            description: section.description,
                        };
                    },
                    root(node) {
                        // the names are the titles which are set above
                        const order: unknown[] = folders.map(section => section.title);
                        node.children.sort((a, b) => order.indexOf(a.name) - order.indexOf(b.name));
                        return node;
                    },
                },
            ],
        },
    }
);

/** the path of the markdown file of a page in the repository */
export function getRepositoryPath(page: (typeof source)["$inferPage"]) {
    const { folder, repositoryDir } = sections[page.type];
    return `${repositoryDir}/${page.path.slice(folder.length + 1)}`;
}

export const docsLlms = llms(source, {
    renderPage: async page => `# ${page.data.title} (${page.url})

${await page.data.getText("processed")}`,
});
