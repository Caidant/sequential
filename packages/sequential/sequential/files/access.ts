// Also used in the browser: no imports of server code.

/** Who can see a file. There is no default, so that no file is public because it was forgotten */
export type FileAccess =
    | {
          /** only callers with one of these scopes (and superusers) can embed or download the file */
          scopes: readonly string[];
          public?: false | undefined;
      }
    | {
          /** everyone who has the url of the file can open it, without login. It does not expire */
          public: true;
          scopes?: undefined;
      };

/** why it is not decided who can see the file, or null */
export function fileAccessProblem(
    access: { scopes?: unknown; public?: unknown } | null | undefined
): string | null {
    const { scopes, public: isPublic } = access ?? {};

    if (isPublic !== undefined && typeof isPublic !== "boolean") {
        return "`public` has to be true if everyone with the url of a file can open it";
    }

    if (
        scopes !== undefined &&
        (!Array.isArray(scopes) || !scopes.every(scope => typeof scope === "string" && scope))
    ) {
        return "the scopes of a file have to be a list of non-empty strings";
    }

    if (isPublic) {
        return scopes === undefined
            ? null
            : "a file has either `scopes` or `public: true`, not both";
    }

    // an empty list too, it must not become public because no scope was left
    return scopes?.length
        ? null
        : "a file needs `scopes` or `public: true`, which decide who can see it";
}
