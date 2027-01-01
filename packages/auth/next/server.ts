// what the files in a Next.js app import, which `withAuth` generates
import { NextResponse, type NextRequest } from "next/server.js";
import type { AuthServer } from "@/server";
import type { AuthTypes } from "@/shared/types";

/**
 * The handlers of the auth API for a route file.
 *
 * @param basePath the path the route file is at. Fails if the server expects another one, as
 * every request would be answered with `not_found`
 */
export function newAuthRoute<T extends AuthTypes>(
    authServer: Pick<AuthServer<T>, "basePath" | "handlers">,
    basePath: string
) {
    if (authServer.basePath !== basePath) {
        throw new Error(
            `the auth API is served at '${basePath}', but \`basePath\` of auth.server is '${authServer.basePath}'. ` +
                `Set the same basePath in withAuth and in auth.server.`
        );
    }

    return authServer.handlers;
}

/**
 * A `proxy` for Next.js which renews expired access tokens before pages render.
 *
 * ```ts
 * export const proxy = newAuthProxy(authServer);
 * ```
 */
export function newAuthProxy<T extends AuthTypes>(
    authServer: Pick<AuthServer<T>, "withFreshSession">
) {
    return (request: NextRequest) =>
        authServer.withFreshSession(request, headers =>
            NextResponse.next({ request: { headers } })
        );
}
