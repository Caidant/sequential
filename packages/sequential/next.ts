import { withWorkflow } from "workflow/next";
import { writeGeneratedFiles, type GenerateOptions } from "./sequential/next/generate.ts";

type NextConfigInput = Parameters<typeof withWorkflow>[0];
type NextConfigObject = Exclude<NextConfigInput, (...args: never[]) => unknown>;

// the server loads these at runtime, bundling them breaks their native or dynamic parts
const SERVER_EXTERNAL_PACKAGES = ["pg", "redis", "@upstash/redis"];

const withExternalPackages = (config: NextConfigObject): NextConfigObject => ({
    ...config,
    serverExternalPackages: [
        ...new Set([...(config.serverExternalPackages ?? []), ...SERVER_EXTERNAL_PACKAGES]),
    ],
});

/**
 * Sets up everything which sequential needs in a Next.js project: the workflow, and the routes
 * below `/.well-known/sequential/`, which are written into the app directory (and ignored by git):
 *
 * - `event`: the webhook of the events, to be passed to `sq.schema.deploy`
 * - `subscribe`: the route of the hooks of "@caidant/sequential/react"
 * - `applyEvents.ts`: the workflow, to be passed to `sq.schema.deploy`
 *
 * ```ts
 * export default withSequential(nextConfig, { sequential: "./sequential" });
 * ```
 */
export function withSequential(
    nextConfig: NextConfigInput,
    options: GenerateOptions
): ReturnType<typeof withWorkflow> {
    writeGeneratedFiles(process.cwd(), options);

    return withWorkflow(
        typeof nextConfig === "function"
            ? async (phase: string, context: { defaultConfig: NextConfigObject }) =>
                  withExternalPackages(await nextConfig(phase, context))
            : withExternalPackages(nextConfig)
    );
}
