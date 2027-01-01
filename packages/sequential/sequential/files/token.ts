import { createHmac, timingSafeEqual } from "node:crypto";
import { filesSecret } from "@/sequential/config";

function sign(tenantId: string, id: string) {
    return createHmac("sha256", filesSecret())
        .update(`sequential-file:${tenantId}:${id}`)
        .digest("base64url");
}

/** allows to read this one file. It is always the same, so that urls don't change between reads */
export function fileToken(tenantId: string, id: string) {
    return `${tenantId}.${id}.${sign(tenantId, id)}`;
}

/** null if the token was not created by us */
export function verifyFileToken(token: string) {
    const [tenantId, id, signature, ...rest] = token.split(".");

    if (!tenantId || !id || !signature || rest.length) {
        return null;
    }

    const expected = Buffer.from(sign(tenantId, id));
    const given = Buffer.from(signature);

    return given.length === expected.length && timingSafeEqual(given, expected)
        ? { tenantId, id }
        : null;
}
