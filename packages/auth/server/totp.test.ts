import { describe, expect, it } from "vitest";
import {
    base32Decode,
    base32Encode,
    matchTotp,
    newTotpSecret,
    totpCode,
    totpCounter,
} from "./totp";

// the test vectors of RFC 6238, appendix B, for SHA1
const secret = base32Encode(Buffer.from("12345678901234567890"));
const vectors: [seconds: number, code: string][] = [
    [59, "94287082"],
    [1111111109, "07081804"],
    [1111111111, "14050471"],
    [1234567890, "89005924"],
    [2000000000, "69279037"],
    [20000000000, "65353130"],
];

describe("totp", () => {
    it.each(vectors)("matches RFC 6238 at %i", (seconds, code) => {
        expect(totpCode(secret, totpCounter(seconds * 1000), 8)).toBe(code);
    });

    it("accepts the codes of the period before and after, and no others", () => {
        const now = 1111111111_000;
        const counter = totpCounter(now);

        for (const offset of [-1, 0, 1]) {
            expect(matchTotp(secret, totpCode(secret, counter + offset), now)).toBe(
                counter + offset
            );
        }
        for (const offset of [-2, 2]) {
            expect(matchTotp(secret, totpCode(secret, counter + offset), now)).toBeNull();
        }
    });

    it.each(["", "12345", "1234567", "abcdef", "12345 "])("rejects '%s'", code => {
        expect(matchTotp(secret, code, Date.now())).toBeNull();
    });

    it.each([
        ["", ""],
        ["f", "MY"],
        ["fo", "MZXQ"],
        ["foo", "MZXW6"],
        ["foob", "MZXW6YQ"],
        ["fooba", "MZXW6YTB"],
        ["foobar", "MZXW6YTBOI"],
    ])("encodes '%s' as base32 (RFC 4648)", (plain, encoded) => {
        expect(base32Encode(Buffer.from(plain))).toBe(encoded);
        expect(Buffer.from(base32Decode(encoded)).toString()).toBe(plain);
    });

    it("creates secrets of 160 bits", () => {
        expect(base32Decode(newTotpSecret())).toHaveLength(20);
        expect(newTotpSecret()).not.toBe(newTotpSecret());
    });
});
