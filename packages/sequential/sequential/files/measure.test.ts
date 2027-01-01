import { describe, expect, it } from "vitest";
import { readImageInfo } from "./measure";

// 123x45 images, written by macOS. HEIC and AVIF store them padded to 124x46, with a crop box
const realFiles = {
    "image/png":
        "iVBORw0KGgoAAAANSUhEUgAAAHsAAAAtCAIAAAABcoPCAAAAbklEQVR4nO3QAQkAIADAMKMYxWhGt4XCHTzA2dhz6Wbj+cFvESdejzjxesSJ1yNOvB5x4vWIE69HnHg94sTrESdejzjxesSJ1yNOvB5x4vWIE69HnHg94sTrESdejzjxesSJ1yNOvB5x4vWI3+4A3xnsL2g/C28AAAAASUVORK5CYII=",
    "image/gif":
        "R0lGODdhewAtAJEAAAAAAIAgQP///wAAACH5BAQAAAAALAAAAAB7AC0AAAJRjI+py+0Po5y02ouz3rz7D4biSJbmiabqyrbuC8fyTNf2jef6zvf+DwwKh8Si8YhMKpfMpvMJjUqn1Kr1is1qt9yu9wsOi8fksvmMTqvX7GcBADs=",
    "image/jpeg":
        "/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAe6ADAAQAAAABAAAALQAAAAD/7QA4UGhvdG9zaG9wIDMuMAA4QklNBAQAAAAAAAA4QklNBCUAAAAAABDUHYzZjwCyBOmACZjs+EJ+/8AAEQgALQB7AwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/bAEMAAgICAgICAwICAwUDAwMFBgUFBQUGCAYGBgYGCAoICAgICAgKCgoKCgoKCgwMDAwMDA4ODg4ODw8PDw8PDw8PD//bAEMBAgICBAQEBwQEBxALCQsQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEP/dAAQACP/aAAwDAQACEQMRAD8A/P8AooooP60CiiigAooooAKKKKACiiigAooooAKKKKACiiigD//Q/P8AooooP60CiiigAooooAKKKKACiiigAooooAKKKKACiiigD//R/P8AooooP60CiiigAooooAKKKKACiiigAooooAKKKKACiiigD//Z",
    "image/heic":
        "AAAAGGZ0eXBoZWljAAAAAGhlaWNtaWYxAAABr21ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAHBpY3QAAAAAAAAAAAAAAAAAAAAAJGRpbmYAAAAcZHJlZgAAAAAAAAABAAAADHVybCAAAAABAAAADnBpdG0AAAAAAAEAAAAjaWluZgAAAAAAAQAAABVpbmZlAgAAAAABAABodmMxAAAAAQ9pcHJwAAAA7WlwY28AAAATY29scm5jbHgAAgACAAaAAAAADGNsbGkAywBAAAAAFGlzcGUAAAAAAAAAfAAAAC4AAAAoY2xhcAAAAHsAAAABAAAALQAAAAH/wAAAAIAAAP/AAAAAgAAAAAAACWlyb3QAAAAAEHBpeGkAAAAAAwgICAAAAHFodmNDAQNwAAAAsAAAAAAAHvAA/P34+AAACwOgAAEAF0ABDAH//wNwAAADALAAAAMAAAMAHnAkoQABACNCAQEDcAAAAwCwAAADAAADAB6gFCBBwnFYh7kWVTcCAgYAgKIAAQAJRAHAYXLIQFMkAAAAGmlwbWEAAAAAAAAAAQABB4ECAwaHhIUAAAAeaWxvYwAAAABEAAABAAEAAAABAAAB1wAAAFsAAAABbWRhdAAAAAAAAABrAAAAVygBr6NZR6Ccf/9hETe/FoOGNlkYvzVSicE6G6FgboDhVG7qRxVyAZap9//h7f//zwDQFH9+azGzj4L3R5rDllDzifRQKjnHpkFXlKXszMiVYT/LjPXRCQ==",
    "image/avif":
        "AAAAGGZ0eXBhdmlmAAAAAGF2aWZtaWYxAAABSm1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAHBpY3QAAAAAAAAAAAAAAAAAAAAAJGRpbmYAAAAcZHJlZgAAAAAAAAABAAAADHVybCAAAAABAAAADnBpdG0AAAAAAAEAAAAjaWluZgAAAAAAAQAAABVpbmZlAgAAAAABAABhdjAxAAAAAKppcHJwAAAAiGlwY28AAAATY29scm5jbHgAAgACAAaAAAAADGNsbGkAywBAAAAAFGlzcGUAAAAAAAAAfAAAAC4AAAAoY2xhcAAAAHsAAAABAAAALQAAAAH/wAAAAIAAAP/AAAAAgAAAAAAACWlyb3QAAAAAEHBpeGkAAAAAAwgICAAAAAxhdjFDgQAMAAAAABppcG1hAAAAAAAAAAEAAQeBAgMGh4SFAAAAHmlsb2MAAAAARAAAAQABAAAAAQAAAXIAAABMAAAAAW1kYXQAAAAAAAAAXBIACg0AAAADL7tP/4ECAgaEMjkUAGJAAQQQRAC0VKhMFw5tT1HFW+72ZTOyG8xbfmvWmdJlsOnpLka08zFfAXrnjhOt+0kzFZHjCVw=",
};

const measure = (data: Uint8Array) => readImageInfo(data);
const text = (value: string) => new TextEncoder().encode(value);
const latin1 = (value: string) => new Uint8Array(Buffer.from(value, "latin1"));
const bytes = (...parts: (Uint8Array | number[])[]) =>
    new Uint8Array(Buffer.concat(parts.map(part => new Uint8Array(part))));

function uint(value: number, length: number, little = false) {
    const result = Array.from({ length }, (_, i) => (value >>> (i * 8)) & 0xff);
    return little ? result : result.reverse();
}

const box = (type: string, ...content: (Uint8Array | number[])[]) => {
    const data = bytes(...content);
    return bytes(uint(data.length + 8, 4), latin1(type), data);
};
const ispe = (width: number, height: number) =>
    box("ispe", uint(0, 4), uint(width, 4), uint(height, 4));
const clap = (width: number, height: number) =>
    box(
        "clap",
        uint(width, 4),
        uint(1, 4),
        uint(height, 4),
        uint(1, 4),
        Array.from({ length: 16 }, () => 0)
    );
const heif = (brands: string[], ...properties: Uint8Array[]) =>
    bytes(
        box("ftyp", latin1(brands[0]!), uint(0, 4), latin1(brands.join(""))),
        box("meta", uint(0, 4), box("hdlr", uint(0, 8)), box("iprp", box("ipco", ...properties)))
    );
const sized = (mimeType: string, width: number, height: number) => ({
    mimeType,
    measurements: { width, height },
});

describe("readImageInfo", () => {
    it.each(Object.entries(realFiles))("measures a real %s", (mimeType, base64) => {
        expect(measure(Buffer.from(base64, "base64"))).toEqual(sized(mimeType, 123, 45));
    });

    it.each(Object.entries(realFiles))("survives a %s which is cut off anywhere", (_, base64) => {
        const data = Buffer.from(base64, "base64");

        for (let length = 0; length < data.length; length++) {
            expect(() => measure(data.subarray(0, length))).not.toThrow();
        }
    });

    describe("heic and avif", () => {
        it("takes the largest image, the others are thumbnails or tiles", () => {
            expect(
                measure(heif(["heic"], ispe(320, 240), ispe(4032, 3024), ispe(512, 512)))
            ).toEqual(sized("image/heic", 4032, 3024));
        });

        it("does not crop to the crop box of a thumbnail", () => {
            expect(
                measure(heif(["heic"], ispe(4032, 3024), ispe(320, 240), clap(319, 239)))
            ).toEqual(sized("image/heic", 4032, 3024));
        });

        it("tells avif from heif by the compatible brands of mif1", () => {
            expect(measure(heif(["mif1", "avif"], ispe(10, 20)))).toEqual(
                sized("image/avif", 10, 20)
            );
            expect(measure(heif(["mif1", "miaf"], ispe(10, 20)))).toEqual(
                sized("image/heif", 10, 20)
            );
        });

        it("has no measurements without an ispe", () => {
            expect(measure(heif(["avif"]))).toEqual({ mimeType: "image/avif" });
        });

        it("does not loop on boxes with an impossible size", () => {
            const data = bytes(
                box("ftyp", latin1("heic"), uint(0, 4)),
                uint(3, 4),
                latin1("meta"),
                uint(0, 8)
            );

            expect(measure(data)).toEqual({ mimeType: "image/heic" });
        });

        it("reads boxes with a 64 bit size", () => {
            const large = bytes(uint(1, 4), latin1("free"), uint(0, 4), uint(20, 4), uint(0, 4));

            expect(measure(heif(["heic"], large, ispe(10, 20)))).toEqual(
                sized("image/heic", 10, 20)
            );
        });

        it("does not take other mp4 files for images", () => {
            expect(measure(box("ftyp", latin1("isom"), uint(0, 4)))).toBeNull();
        });
    });

    describe("svg", () => {
        it.each([
            ["width and height", `<svg width="30" height="20"></svg>`, 30, 20],
            ["pixels", `<svg width="30px" height='20px'/>`, 30, 20],
            ["fractions, rounded", `<svg width="30.6" height="19.5"/>`, 31, 20],
            ["a viewBox", `<svg viewBox="0 0 64 32"/>`, 64, 32],
            ["a viewBox with commas", `<svg viewBox="0, 0, 64, 32"/>`, 64, 32],
            [
                "width and height before the viewBox",
                `<svg viewBox="0 0 64 32" width="10" height="5"/>`,
                10,
                5,
            ],
            [
                "the viewBox for relative sizes",
                `<svg viewBox="0 0 64 32" width="100%" height="100%"/>`,
                64,
                32,
            ],
            ["an xml declaration", `<?xml version="1.0"?>\n<svg width="3" height="2"/>`, 3, 2],
            [
                "a comment and a doctype",
                `<!-- <svg width="9"> -->\n<!DOCTYPE svg>\n<svg width="3" height="2"/>`,
                3,
                2,
            ],
            ["a namespace prefix", `<svg:svg width="3" height="2"/>`, 3, 2],
            ["a > inside of an attribute", `<svg data-label="a > b" width="3" height="2"/>`, 3, 2],
        ])("reads %s", (_, source, width, height) => {
            expect(measure(text(source))).toEqual(sized("image/svg+xml", width, height));
        });

        it.each([
            ["no size at all", `<svg xmlns="http://www.w3.org/2000/svg"/>`],
            ["only relative sizes", `<svg width="100%" height="100%"/>`],
            ["a broken viewBox", `<svg viewBox="0 0 wide"/>`],
            ["only the size of a child", `<svg><rect width="10" height="10"/></svg>`],
        ])("has no measurements with %s", (_, source) => {
            expect(measure(text(source))).toEqual({ mimeType: "image/svg+xml" });
        });

        it.each([
            ["other xml", `<?xml version="1.0"?><feed/>`],
            ["html with an svg in it", `<html><svg width="3" height="2"/></html>`],
            ["an unclosed comment", `<!-- <svg width="3" height="2"/>`],
        ])("does not take %s for an svg", (_, source) => {
            expect(measure(text(source))).toBeNull();
        });
    });

    describe("other formats", () => {
        const bmp = (height: number) =>
            bytes(
                latin1("BM"),
                uint(0, 12),
                uint(40, 4, true),
                uint(640, 4, true),
                uint(height, 4, true)
            );

        it("reads bmp, also stored top down", () => {
            expect(measure(bmp(480))).toEqual(sized("image/bmp", 640, 480));
            expect(measure(bmp(-480))).toEqual(sized("image/bmp", 640, 480));
        });

        it.each([true, false])("reads tiff (little endian: %s)", little => {
            const entry = (tag: number, type: number, value: number) => [
                ...uint(tag, 2, little),
                ...uint(type, 2, little),
                ...uint(1, 4, little),
                ...(type === 3 ? [...uint(value, 2, little), 0, 0] : uint(value, 4, little)),
            ];
            const data = bytes(
                latin1(little ? "II*\0" : "MM\0*"),
                uint(8, 4, little),
                uint(2, 2, little),
                entry(256, 3, 800),
                entry(257, 4, 600)
            );

            expect(measure(data)).toEqual(sized("image/tiff", 800, 600));
        });

        const webp = (chunk: string, ...content: number[][]) =>
            bytes(latin1("RIFF"), uint(0, 4), latin1(`WEBP${chunk}`), uint(0, 4), ...content);

        it.each([
            ["VP8X", webp("VP8X", uint(0, 4), uint(299, 3, true), uint(199, 3, true))],
            ["VP8 ", webp("VP8 ", uint(0, 6), uint(300, 2, true), uint(200, 2, true))],
            ["VP8L", webp("VP8L", [0x2f], uint(299 | (199 << 14), 4, true))],
        ])("reads webp of the kind %s", (_, data) => {
            expect(measure(data)).toEqual(sized("image/webp", 300, 200));
        });

        it("has no measurements for an image of the size 0", () => {
            expect(measure(bmp(0))).toEqual({ mimeType: "image/bmp" });
        });

        it.each([
            ["nothing", new Uint8Array()],
            ["text", text("hello")],
            ["a pdf", text("%PDF-1.7")],
        ])("knows that %s is no image", (_, data) => {
            expect(measure(data)).toBeNull();
        });
    });
});
