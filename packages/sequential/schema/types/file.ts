/** the type of a projection field which stores the id of an uploaded file */
export type FileFieldType = "File" | "File|Null";

/** what reads return for a file field */
export type FileData = {
    id: string;
    name: string;
    mimeType: string;
    /** in bytes */
    size: number;
    /** with scopes, `url` and `downloadUrl` need the JWT of a caller with one of them */
    scopes: string[];
    /** only for images */
    measurements?: { width: number; height: number };
    /** to embed the file, e.g. as the `src` of an `img`. Only works for images, videos and audio */
    url: string;
    downloadUrl: string;
};
