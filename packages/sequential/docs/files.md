---
title: Files
description: Upload files to S3 and use them as fields of projections.
highlight:
  title: "Files as fields"
  text: "Uploads go to S3 and are used like any other field. Unused files are cleaned up."
---

Fields of the type `"File"` hold uploaded files. Events carry the id of the file, reads return the file.

1. Add the [configuration](./configuration.md):

    ```ts
    secrets: { files: process.env.FILES_SECRET }, // signs the urls of the files
    files: {
        permissions: { upload: ["files:write"] }, // without, only superusers can upload
        s3: {
            bucket: process.env.S3_BUCKET,
            region: process.env.S3_REGION,
            accessKeyId: process.env.S3_ACCESS_KEY_ID,
            secretAccessKey: process.env.S3_SECRET_ACCESS_KEY,
            // endpoint and prefix as for the archive. Without `s3`, `archive.s3` is used
        },
    },
    ```

2. Declare the field. In events and in `logic` it is the id:

    ```ts
    const avatarChanged = defineEvent({
        name: "AvatarChanged",
        payloadFields: { userId: "ID", fileId: "ID" },
    });

    const users = defineProjection([avatarChanged], {
        // …
        fields: { avatar: "File|Null" }, // or "File", also inside of objects and arrays
        upsert: { AvatarChanged: "userId" },
        logic: event => ({ avatar: event.payloadFields.fileId }),
    });
    ```

3. Upload and publish:

    ```ts
    // in the browser
    import { uploadFile } from "@caidant/sequential/files";

    const fileId = await uploadFile(file, {
        scopes: ["users:read"], // or `public: true`, see "Who can see a file"
        onProgress: part => console.log(part),
    });

    // or on the server
    const fileId = await sq.uploadFile(tenantId, caller, {
        name: "me.png",
        data,
        scopes: ["users:read"],
    });
    ```

4. [Read](./reading.md) it, also with the [hooks](./react.md):

    ```ts
    const user = await sq.getById(tenantId, caller, "users", "u1");
    // user.avatar:
    // {
    //     id: "…",
    //     name: "me.png",
    //     mimeType: "image/png",
    //     size: 48213,                                    // bytes
    //     scopes: ["users:read"],                         // empty for a public file
    //     measurements: { width: 512, height: 512 },      // only images
    //     url: "/.well-known/sequential/files/embed/…",   // <img src>, images, videos and audio
    //     downloadUrl: "/.well-known/sequential/files/download/…",
    // }
    ```

5. Add the `cleanup-files` [cron job](./operations.md#cron-jobs), to [delete unused files](#unused-files).

- the same content is stored once per tenant. Uploading it again with the same name and
  [scopes](#who-can-see-a-file) returns the same id
- images are recognized by their content and measured: PNG, JPEG, GIF, WebP, BMP, TIFF, SVG, HEIC and
  AVIF. The type of other files is the one given with the upload
- a file field is `null` in reads if there is no file with its id, also for `"File"`
- filters compare the id (`{ avatar: { eq: fileId } }`), [queries](./queries.md) return the id.
  A file field cannot be used in `restrict`

## Who can see a file

Every upload has to say it, there is no default. It is fixed for the id of the file:

```ts
await uploadFile(file, { scopes: ["hr"] }); // in the browser
await uploadFile(file, { public: true });
await sq.uploadFile(tenantId, caller, { name, data, scopes: ["hr"] }); // on the server
```

| Upload with      | `url` and `downloadUrl` open for                                                 |
| ---------------- | -------------------------------------------------------------------------------- |
| `scopes: ["hr"]` | a [JWT](./react.md#authentication) of the tenant with one of the scopes, or of a superuser |
| `public: true`   | everyone who has them, without login. They don't expire                          |

Neither of them, an empty list of scopes, or both is an error, before anything is stored (400 over HTTP).

The JWT is taken from the first of these which is sent:

1. `Authorization: Bearer` header
2. query param `jwt`, e.g. for other origins: `${file.url}?jwt=${token}`
3. the cookie `sequential-token` (`auth.cookie`). If your login sets it, `<img src={file.url} />` just works

- without a valid JWT the answer is a 401, without one of the scopes a 403
- URLs end up in logs and browser histories, so use short-lived tokens as query param
- scopes protect the content. Reads return name, type and size to everyone who can read the field
- changing `secrets.files` invalidates the urls of all files

## Routes

The bucket stays private, everything goes through the generated `files` route:

| Path                                      | Access                                                                                                                   |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `POST upload?name=…&scope=…`              | [JWT](./react.md#authentication) and an upload scope. The body is the file, `application/octet-stream`. Repeat `scope` for several, or `public=true` instead |
| `POST upload/chunked`                     | the same. `{ name, size, mimeType?, scopes }` as JSON, or `public: true` instead of `scopes`, answers `{ uploadId, chunkSize }`                                |
| `PUT upload/chunked/<uploadId>/<n>`       | the same. Chunk `n` of the file, from 0                                                                                  |
| `POST upload/chunked/<uploadId>/complete` | the same. `{}` as JSON, answers `{ id }`                                                                                 |
| `GET embed/<token>`                       | the signed `url` of a read                                                                                               |
| `GET download/<token>`                    | the signed `downloadUrl` of a read                                                                                       |

- `uploadFile` of `@caidant/sequential/files` sends files over 4 MB in chunks, so the 4.5 MB request
  limit of Vercel does not apply. Files can be up to `files.maxSizeMb`, and are held in memory once
  while they are stored
- your own authentication, for uploads and for files with scopes:
  `sq.handleFiles(request, { resolveContext })`, as for the hooks

## Unused files

With the `cleanup-files` [cron job](./operations.md#cron-jobs):

1. A file which no file field of any projection references for `files.unusedAfterDays` (default 30)
   is marked for deletion. The time counts from the upload, or from the first run which finds it unused
2. After another `files.deleteAfterDays` (default 7) it is checked again. If it is still not
   referenced it is deleted, else it is unmarked

- all deployments which are not superseded count. Tenants for which a deployment is still filling
  its tables are left for a later run
- **only projections count, not events.** A projection which is added later and would show a deleted
  file from old events gets `null`
- [invalidating](./gdpr.md) does not delete files right away. Give the file field a `gdpr`
  fallback, then the file becomes unused and is deleted like any other
- chunked uploads which are not completed within 24 hours are removed
- the response is `{ deleted, failed }`, with status 500 if a tenant failed. From your own code:
  `sq.schema.cleanupFiles()`
