// Reads the type and the dimensions of an image from its header, without decoding it.

export interface ImageInfo {
    mimeType: string;
    /** missing if the file is of this type, but its dimensions could not be read */
    measurements?: { width: number; height: number };
}

/** null if the content is none of the known image formats */
export function readImageInfo(data: Uint8Array): ImageInfo | null {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);

    for (const format of formats) {
        const mimeType = format.detect(data);

        if (mimeType) {
            let size: Size | null;
            try {
                size = format.measure(data, view);
            } catch (error) {
                // a truncated or broken header points outside of the file
                if (!(error instanceof RangeError)) {
                    throw error;
                }
                size = null;
            }

            return size && isValid(size)
                ? { mimeType, measurements: { width: size[0], height: size[1] } }
                : { mimeType };
        }
    }

    return null;
}

type Size = [width: number, height: number];

// postgres stores them as INTEGER
const isValid = (size: Size) =>
    size.every(value => Number.isSafeInteger(value) && value > 0 && value <= 0x7fffffff);

const ascii = (data: Uint8Array, start: number, length: number) =>
    String.fromCharCode(...data.subarray(start, start + length));

interface Format {
    detect: (data: Uint8Array) => string | null;
    measure: (data: Uint8Array, view: DataView) => Size | null;
}

const png: Format = {
    detect: data => (ascii(data, 0, 8) === "\x89PNG\r\n\x1a\n" ? "image/png" : null),
    measure: (_, view) => [view.getUint32(16), view.getUint32(20)],
};

const gif: Format = {
    detect: data => (/^GIF8[79]a$/.test(ascii(data, 0, 6)) ? "image/gif" : null),
    measure: (_, view) => [view.getUint16(6, true), view.getUint16(8, true)],
};

const jpeg: Format = {
    detect: data =>
        data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff ? "image/jpeg" : null,
    measure: (data, view) => {
        let offset = 2;

        while (offset < data.length) {
            if (data[offset] !== 0xff) {
                return null;
            }

            const marker = view.getUint8(offset + 1);

            // fill bytes before a marker
            if (marker === 0xff) {
                offset++;
            } else if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
                offset += 2;
            } else if (
                // the start of a frame, the others in this range define tables
                marker >= 0xc0 &&
                marker <= 0xcf &&
                ![0xc4, 0xc8, 0xcc].includes(marker)
            ) {
                return [view.getUint16(offset + 7), view.getUint16(offset + 5)];
            } else {
                offset += 2 + view.getUint16(offset + 2);
            }
        }

        return null;
    },
};

const bmp: Format = {
    detect: data => (ascii(data, 0, 2) === "BM" && data.length >= 26 ? "image/bmp" : null),
    measure: (_, view) =>
        view.getUint32(14, true) === 12
            ? [view.getUint16(18, true), view.getUint16(20, true)]
            : // a negative height means that the rows are stored top down
              [view.getInt32(18, true), Math.abs(view.getInt32(22, true))],
};

const tiff: Format = {
    detect: data => (["II*\0", "MM\0*"].includes(ascii(data, 0, 4)) ? "image/tiff" : null),
    measure: (data, view) => {
        const little = data[0] === 0x49;
        const directory = view.getUint32(4, little);
        const entries = view.getUint16(directory, little);
        let width = 0;
        let height = 0;

        for (let i = 0; i < entries; i++) {
            const entry = directory + 2 + i * 12;
            const tag = view.getUint16(entry, little);

            if (tag === 256 || tag === 257) {
                const value =
                    view.getUint16(entry + 2, little) === 3
                        ? view.getUint16(entry + 8, little)
                        : view.getUint32(entry + 8, little);

                if (tag === 256) {
                    width = value;
                } else {
                    height = value;
                }
            }
        }

        return [width, height];
    },
};

const webp: Format = {
    detect: data =>
        ascii(data, 0, 4) === "RIFF" && ascii(data, 8, 4) === "WEBP" ? "image/webp" : null,
    measure: (data, view) => {
        const uint24 = (offset: number) =>
            view.getUint16(offset, true) | (view.getUint8(offset + 2) << 16);

        switch (ascii(data, 12, 4)) {
            case "VP8X":
                return [uint24(24) + 1, uint24(27) + 1];
            case "VP8 ":
                return [view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff];
            case "VP8L": {
                const bits = view.getUint32(21, true);
                return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1];
            }
            default:
                return null;
        }
    },
};

const HEIF_BRANDS: Record<string, string> = {
    avif: "image/avif",
    avis: "image/avif",
    heic: "image/heic",
    heix: "image/heic",
    heim: "image/heic",
    heis: "image/heic",
    hevc: "image/heic-sequence",
    hevm: "image/heic-sequence",
    hevs: "image/heic-sequence",
    mif1: "image/heif",
    msf1: "image/heif-sequence",
};

/**
 * HEIC and AVIF are the same container: nested boxes, of which `meta > iprp > ipco > ispe` hold the
 * dimensions. There is one `ispe` per image in the file, also for thumbnails and for the tiles of a
 * grid, so the largest one is taken. Encoders pad images to even sizes, a `clap` box next to it
 * crops the padding off again.
 */
const heif: Format = {
    detect: data => {
        if (ascii(data, 4, 4) !== "ftyp") {
            return null;
        }

        const major = HEIF_BRANDS[ascii(data, 8, 4)];

        // "mif1" only says that it is HEIF, the compatible brands tell which codec
        if (major !== "image/heif") {
            return major ?? null;
        }

        const end = Math.min(
            data.length,
            new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(0)
        );

        for (let offset = 16; offset + 4 <= end; offset += 4) {
            if (ascii(data, offset, 4) === "avif") {
                return "image/avif";
            }
        }

        return major;
    },
    measure: (data, view) => {
        let width = 0;
        let height = 0;
        let crop: Size | null = null;

        const readBoxes = (start: number, end: number) => {
            let offset = start;

            while (offset + 8 <= end) {
                let size = view.getUint32(offset);
                let header = 8;

                if (size === 1) {
                    // the size does not fit into 32 bit and follows the type
                    size = Number(view.getBigUint64(offset + 8));
                    header = 16;
                } else if (size === 0) {
                    // the box goes until the end
                    size = end - offset;
                }

                if (size < header) {
                    return;
                }

                const content = offset + header;
                const contentEnd = Math.min(offset + size, end);

                switch (ascii(data, offset + 4, 4)) {
                    case "meta":
                        // a "full box": version and flags come before its children
                        readBoxes(content + 4, contentEnd);
                        break;
                    case "iprp":
                    case "ipco":
                        readBoxes(content, contentEnd);
                        break;
                    case "ispe":
                        if (contentEnd - content >= 12) {
                            width = Math.max(width, view.getUint32(content + 4));
                            height = Math.max(height, view.getUint32(content + 8));
                        }
                        break;
                    case "clap":
                        if (contentEnd - content >= 16) {
                            crop = [
                                Math.round(view.getUint32(content) / view.getUint32(content + 4)),
                                Math.round(
                                    view.getUint32(content + 8) / view.getUint32(content + 12)
                                ),
                            ];
                        }
                        break;
                }

                offset += size;
            }
        };

        readBoxes(0, data.length);

        const cropped = crop as Size | null;
        // one which is much smaller belongs to another image of the file, like a thumbnail
        const isPadding = (full: number, value: number) => value <= full && full - value < 64;

        return cropped && isPadding(width, cropped[0]) && isPadding(height, cropped[1])
            ? cropped
            : [width, height];
    },
};

/** how much of a file is searched for the opening tag of an svg */
const SVG_HEAD_BYTES = 64 * 1024;

function svgTag(data: Uint8Array) {
    const head = new TextDecoder().decode(data.subarray(0, SVG_HEAD_BYTES));
    let rest = head.trimStart();

    // the xml declaration, comments and a doctype can come before the root element
    for (;;) {
        const end = rest.startsWith("<?")
            ? "?>"
            : rest.startsWith("<!--")
              ? "-->"
              : rest.startsWith("<!")
                ? ">"
                : null;

        if (!end) {
            break;
        }

        const index = rest.indexOf(end);
        if (index === -1) {
            return null;
        }

        rest = rest.slice(index + end.length).trimStart();
    }

    return /^<(?:[\w-]+:)?svg(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>/.exec(rest)?.[0] ?? null;
}

function svgAttribute(tag: string, name: string) {
    const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(tag);
    return match ? (match[1] ?? match[2]!).trim() : null;
}

/** null for missing values and relative ones like "100%", which say nothing about the size */
function svgLength(value: string | null) {
    const match = value === null ? null : /^(\d*\.?\d+(?:e[+-]?\d+)?)\s*(?:px)?$/i.exec(value);
    return match ? Number(match[1]) : null;
}

const svg: Format = {
    detect: data => (svgTag(data) ? "image/svg+xml" : null),
    measure: data => {
        const tag = svgTag(data)!;
        const viewBox = svgAttribute(tag, "viewBox")
            ?.split(/[\s,]+/)
            .map(Number);
        const box = viewBox?.length === 4 && viewBox.every(Number.isFinite) ? viewBox : null;

        // width and height win over the viewBox
        const width = svgLength(svgAttribute(tag, "width")) ?? box?.[2];
        const height = svgLength(svgAttribute(tag, "height")) ?? box?.[3];

        return width === undefined || height === undefined
            ? null
            : [Math.round(width), Math.round(height)];
    },
};

const formats = [png, gif, jpeg, bmp, tiff, webp, heif, svg];
