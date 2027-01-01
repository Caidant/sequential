import type { Config } from "./config";

/** a cookie to set, in the shape which `cookies().set` of Next.js takes */
export interface AuthCookie {
    name: string;
    value: string;
    options: {
        httpOnly: true;
        secure: boolean;
        sameSite: "lax";
        path: string;
        /** seconds, 0 deletes the cookie */
        maxAge: number;
        domain?: string;
    };
}

function isLocalHttp(url: URL) {
    const host = url.hostname;
    return (
        url.protocol === "http:" &&
        (host === "localhost" ||
            host.endsWith(".localhost") ||
            host === "127.0.0.1" ||
            host === "[::1]")
    );
}

export function newCookie(
    config: Config,
    tenantId: string,
    name: string,
    value: string,
    maxAge: number
): AuthCookie {
    return {
        name,
        value,
        options: {
            httpOnly: true,
            secure: !isLocalHttp(config.baseUrl(tenantId)),
            sameSite: "lax",
            path: "/",
            maxAge,
            ...(config.cookies.domain ? { domain: config.cookies.domain } : {}),
        },
    };
}

export function serializeCookie({ name, value, options }: AuthCookie) {
    return [
        `${name}=${encodeURIComponent(value)}`,
        `Path=${options.path}`,
        `Max-Age=${options.maxAge}`,
        ...(options.domain ? [`Domain=${options.domain}`] : []),
        "HttpOnly",
        ...(options.secure ? ["Secure"] : []),
        "SameSite=Lax",
    ].join("; ");
}

export function parseCookies(header: string | null) {
    const result = new Map<string, string>();

    for (const part of (header ?? "").split(";")) {
        const separator = part.indexOf("=");
        if (separator < 0) {
            continue;
        }

        const name = part.slice(0, separator).trim();
        if (result.has(name)) {
            continue;
        }

        try {
            result.set(name, decodeURIComponent(part.slice(separator + 1).trim()));
        } catch {
            // not one of ours
        }
    }

    return result;
}

/** the header with these cookies replaced, or removed if their value is null */
export function replaceCookies(header: string | null, changes: Record<string, string | null>) {
    const parts = (header ?? "")
        .split(";")
        .map(part => part.trim())
        .filter(part => part && !Object.hasOwn(changes, part.split("=")[0]!.trim()));

    for (const [name, value] of Object.entries(changes)) {
        if (value !== null) {
            parts.push(`${name}=${encodeURIComponent(value)}`);
        }
    }

    return parts.join("; ");
}
