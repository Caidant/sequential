import { timingSafeEqual } from "node:crypto";

/** whether the header is `Bearer <secret>`, in constant time */
export function isBearerAuthorized(header: string | null, secret: string) {
    const expected = Buffer.from(`Bearer ${secret}`);
    const actual = Buffer.from(header ?? "");

    return actual.length === expected.length && timingSafeEqual(actual, expected);
}
