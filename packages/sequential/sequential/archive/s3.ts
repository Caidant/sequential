import { s3Settings } from "@/sequential/config";
import * as s3 from "@/sequential/s3";

export const putObject = (key: string, body: Uint8Array) =>
    s3.putObject(s3Settings(), key, body, "application/gzip");

export const getObject = (key: string, range?: string) => s3.getObject(s3Settings(), key, range);
export { S3Error } from "@/sequential/s3";
