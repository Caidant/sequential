/** Settings of `newSequential`. Environment variables are not read, pass them in. */
export interface SequentialConfig {
    database?: {
        /** Postgres, without the database name */
        url?: string | undefined;
    };
    redis?: {
        url?: string | undefined;
        /** for Upstash http */
        token?: string | undefined;
    };
    /** verifies the JWT of the hooks, one of the two keys is required */
    auth?: {
        /** the cookie with the JWT, if there is no Authorization header */
        cookie?: string | undefined;
        /**
         * Only tokens with one of these as `iss` are accepted. Set it with `jwksUrl`, if its keys
         * sign the tokens of more than this app
         */
        issuer?: string | readonly string[] | undefined;
        /** only tokens with one of these as `aud` are accepted, see `issuer` */
        audience?: string | readonly string[] | undefined;
    } & (
        | {
              /** shared secret, at least 32 characters */
              jwtSecret: string | undefined;
              /** url of the public keys. */
              jwksUrl?: string | undefined;
          }
        | {
              /** shared secret, at least 32 characters */
              jwtSecret?: string | undefined;
              /** url of the public keys. */
              jwksUrl: string | undefined;
          }
    );
    /** random values of at least 32 characters, a different one for each */
    secrets?: {
        deploy?: string | undefined;
        webhook?: string | undefined;
        cron?: string | undefined;
        /** signs the urls of files */
        files?: string | undefined;
    };
    deployments?: {
        id?: string | undefined;
        maxAgeHours?: number | undefined;
    };
    /** what the hooks can ask the server for */
    limits?: {
        /** rows of a live `getAll` or `queryAll`, it fails with more. Default 10000 */
        liveReadRows?: number | undefined;
        /**
         * Live reads which are open at the same time, per user (`sub` of the claims) and running
         * process. Callers without a `sub` are not limited. Default 200
         */
        liveReadsPerUser?: number | undefined;
    };
    /** uploaded files, for fields of the type "File" */
    files?: {
        permissions?: {
            /** who may upload files, without only superusers */
            upload?: readonly string[] | undefined;
        };
        /** largest file which can be uploaded, default 100 */
        maxSizeMb?: number | undefined;
        /** files are marked for deletion once no projection references them this long, default 30 */
        unusedAfterDays?: number | undefined;
        /** marked files are deleted if they are still not referenced after this long, default 7 */
        deleteAfterDays?: number | undefined;
        /** where the route of the files is served, default "/.well-known/sequential/files" */
        url?: string | undefined;
        /** default is the storage of the archive */
        s3?: {
            bucket?: string | undefined;
            region?: string | undefined;
            accessKeyId?: string | undefined;
            secretAccessKey?: string | undefined;
            /** for S3 compatible storages, addressed path style. Default is AWS */
            endpoint?: string | undefined;
            /** put in front of the keys of all objects */
            prefix?: string | undefined;
        };
    };
    /** moves old events to S3 */
    archive?: {
        /** events are archived once they are this old. Without it, nothing new is archived */
        olderThanDays?: number | undefined;
        /** events per archive, only full archives are written */
        batchSize?: number | undefined;
        s3?: {
            bucket?: string | undefined;
            region?: string | undefined;
            accessKeyId?: string | undefined;
            secretAccessKey?: string | undefined;
            /** for S3 compatible storages, addressed path style. Default is AWS */
            endpoint?: string | undefined;
            /** put in front of the keys of all objects */
            prefix?: string | undefined;
        };
    };
}
