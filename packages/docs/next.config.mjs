import { createMDX } from "fumadocs-mdx/next";

const withMDX = createMDX();

/** @type {import('next').NextConfig} */
const config = {
    reactStrictMode: true,
    turbopack: {
        // the pages are in packages/sequential, their compiled modules import packages of this app
        resolveAlias: {
            "fumadocs-core/server": "./node_modules/fumadocs-core/dist/server.js",
            "react/jsx-runtime": "./node_modules/react/jsx-runtime.js",
        },
    },
    async rewrites() {
        return [
            {
                source: "/docs/:path*.md",
                destination: "/llms.mdx/docs/:path*.md",
            },
            {
                source: "/docs/:path*.txt",
                destination: "/llms.mdx/docs/:path*.txt",
            },
        ];
    },
};

export default withMDX(config);
