import { writeGeneratedFiles, type GenerateOptions } from "./next/generate.ts";

export type AuthNextOptions = GenerateOptions;

// the server loads these at runtime, bundling them breaks their dynamic parts
const SERVER_EXTERNAL_PACKAGES = ["redis", "@upstash/redis"];

function withExternalPackages<Config>(config: Config): Config {
    const { serverExternalPackages = [] } = config as { serverExternalPackages?: string[] };

    return {
        ...config,
        serverExternalPackages: [
            ...new Set([...serverExternalPackages, ...SERVER_EXTERNAL_PACKAGES]),
        ],
    };
}

/**
 * Sets up the auth in a Next.js project: serves the API under `basePath` with a generated route
 * (ignored by git), and creates a `proxy.ts` if the project has none.
 *
 * ```ts
 * export default withSequential(withAuth(nextConfig, { auth: "./auth-server" }), {
 *     sequential: "./sequential",
 * });
 * ```
 *
 * Takes a config or a function which returns one, and returns the same, so it can be combined with
 * other wrappers in any order.
 */
export function withAuth<Config>(
    nextConfig: Config,
    options: AuthNextOptions
): Config extends (...args: infer Args) => infer Result
    ? (...args: Args) => Promise<Awaited<Result>>
    : Config {
    writeGeneratedFiles(process.cwd(), options);

    if (typeof nextConfig === "function") {
        return (async (...args: unknown[]) =>
            withExternalPackages(await nextConfig(...args))) as never;
    }

    return withExternalPackages(nextConfig) as never;
}
