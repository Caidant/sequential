import { createHmac, randomBytes } from "node:crypto";
import { safeEqual } from "./crypto";

// TOTP of RFC 6238 with the parameters which all authenticator apps support

const PERIOD_SECONDS = 30;
const DIGITS = 6;
/** how many periods a code may be off, for clocks which are and codes which are typed slowly */
const WINDOW = 1;

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(data: Uint8Array) {
    let result = "";
    let bits = 0;
    let value = 0;

    for (const byte of data) {
        value = (value << 8) | byte;
        bits += 8;

        while (bits >= 5) {
            bits -= 5;
            result += BASE32[(value >>> bits) & 31];
        }
        value &= (1 << bits) - 1;
    }

    if (bits) {
        result += BASE32[(value << (5 - bits)) & 31];
    }

    return result;
}

export function base32Decode(encoded: string) {
    const result: number[] = [];
    let bits = 0;
    let value = 0;

    for (const character of encoded.toUpperCase().replace(/=+$/, "")) {
        const index = BASE32.indexOf(character);
        if (index < 0) {
            throw new Error("invalid base32");
        }

        value = (value << 5) | index;
        bits += 5;

        if (bits >= 8) {
            bits -= 8;
            result.push((value >>> bits) & 255);
            value &= (1 << bits) - 1;
        }
    }

    return new Uint8Array(result);
}

export function newTotpSecret() {
    return base32Encode(randomBytes(20));
}

export function totpCode(secret: string, counter: number, digits = DIGITS) {
    const message = Buffer.alloc(8);
    message.writeBigUInt64BE(BigInt(counter));
    const hash = createHmac("sha1", base32Decode(secret)).update(message).digest();
    const offset = hash[hash.length - 1]! & 15;
    const number = (hash.readUInt32BE(offset) & 0x7fffffff) % 10 ** digits;

    return String(number).padStart(digits, "0");
}

export function totpCounter(timeMs: number) {
    return Math.floor(timeMs / 1000 / PERIOD_SECONDS);
}

/** the counter whose code this is, or null. Whether it was used already is up to the caller */
export function matchTotp(secret: string, code: string, timeMs: number) {
    if (!/^\d{6}$/.test(code)) {
        return null;
    }

    const now = totpCounter(timeMs);

    for (let counter = now - WINDOW; counter <= now + WINDOW; counter++) {
        if (safeEqual(totpCode(secret, counter), code)) {
            return counter;
        }
    }

    return null;
}

export function otpauthUri(secret: string, issuer: string, account: string) {
    const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
    return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${DIGITS}&period=${PERIOD_SECONDS}`;
}
