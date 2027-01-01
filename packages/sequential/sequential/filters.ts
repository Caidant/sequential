type Filters = { filter?: unknown; additionalFilters?: unknown };

const missing = (value: unknown) =>
    value === undefined ? "is undefined" : value === null ? "is null" : null;

/**
 * Why the filters of a read cannot be used, or null. A condition without a value would match every
 * row, so it is an error and not ignored. Also used by the hooks: JSON has no undefined, the server
 * would not see that a condition is missing.
 */
export function incompleteFilter(params: Filters | undefined): string | null {
    const additional = (params?.additionalFilters ?? []) as unknown[];

    for (const filter of additional) {
        const problem = missing(filter);
        if (problem) {
            return `one of the additional filters ${problem}, leave it out instead`;
        }
    }

    for (const filter of [params?.filter ?? {}, ...additional]) {
        for (const [field, condition] of Object.entries(filter as object)) {
            const problem = missing(condition);
            if (problem) {
                return `the filter field '${field}' ${problem}, leave it out to not filter by it`;
            }

            const operators = Object.entries(condition as object);
            if (!operators.length) {
                return `the filter field '${field}' has no operator, leave it out to not filter by it`;
            }

            for (const [operator, value] of operators) {
                if (value === undefined) {
                    return `'${operator}' of the filter field '${field}' is undefined, leave it out to not filter by it`;
                }
            }
        }
    }

    return null;
}
