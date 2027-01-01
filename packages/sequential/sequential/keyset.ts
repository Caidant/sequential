// Keyset pagination: a cursor remembers the values of the sort columns of a row, the next page starts
// after them. Unlike an offset this does not shift when other rows are added or deleted.

export interface SortColumn {
    field: string;
    direction: "asc" | "desc";
    nullable: boolean;
}

export interface Cursor {
    /** the values of the sort columns as postgres prints them, so that no precision is lost */
    values: (string | null)[];
    /** whether the row of the cursor belongs to the result */
    inclusive?: boolean;
}

/** the order which is exactly the other way round, including the position of nulls */
export function reverseColumns(columns: SortColumn[]): SortColumn[] {
    return columns.map(column => ({
        ...column,
        direction: column.direction === "asc" ? "desc" : "asc",
    }));
}

/** nulls are last in ascending and first in descending order, the default of postgres */
export function orderByClause(columns: SortColumn[]) {
    const parts = columns.map(c => `t.${c.field} ${c.direction.toUpperCase()}`);
    return ` ORDER BY ${parts.join(", ")}`;
}

/**
 * The condition for the rows which come after the cursor in the order of the columns. The last
 * column has to be unique. Its parameters are numbered from `firstPlaceholder` on.
 */
export function afterCursorCondition(columns: SortColumn[], cursor: Cursor, firstPlaceholder = 1) {
    const values: string[] = [];
    const equal: string[] = [];
    const after: string[] = [];
    let bound = "";

    columns.forEach(({ field, direction, nullable }, i) => {
        const value = cursor.values[i] ?? null;
        const column = `t.${field}`;
        const isAscending = direction === "asc";
        let greater: string | undefined;
        let same: string;

        if (value === null) {
            // nulls are at the end of an ascending order, so nothing comes after them
            greater = isAscending ? undefined : `${column} IS NOT NULL`;
            same = `${column} IS NULL`;
        } else {
            values.push(value);
            const placeholder = `$${firstPlaceholder + values.length - 1}`;
            greater = `${column} ${isAscending ? ">" : "<"} ${placeholder}`;
            greater = isAscending && nullable ? `(${greater} OR ${column} IS NULL)` : greater;
            same = `${column} = ${placeholder}`;

            // implied by the rest, but it lets postgres use an index to skip to the cursor
            if (i === 0 && !nullable) {
                bound = `${column} ${isAscending ? ">=" : "<="} ${placeholder} AND `;
            }
        }

        if (greater) {
            after.push([...equal, greater].join(" AND "));
        }
        equal.push(same);
    });

    if (cursor.inclusive) {
        after.push(equal.join(" AND "));
    }

    const condition = after.length ? after.map(part => `(${part})`).join(" OR ") : "FALSE";

    return { condition: `(${bound}(${condition}))`, values };
}

/** what a cursor is only valid for */
function cursorKey(projectionName: string, columns: SortColumn[]) {
    return [projectionName, ...columns.map(c => `${c.field} ${c.direction}`)].join(",");
}

export function encodeCursor(projectionName: string, columns: SortColumn[], cursor: Cursor) {
    const content = [cursorKey(projectionName, columns), cursor.values, !!cursor.inclusive];
    return Buffer.from(JSON.stringify(content)).toString("base64url");
}

export function decodeCursor(
    encoded: string,
    projectionName: string,
    columns: SortColumn[]
): Cursor {
    let content: unknown;

    try {
        content = JSON.parse(Buffer.from(encoded, "base64url").toString());
    } catch {
        content = undefined;
    }

    const [key, values, inclusive] = Array.isArray(content) ? content : [];

    if (
        !Array.isArray(values) ||
        !values.every(value => value === null || typeof value === "string")
    ) {
        throw new Error("invalid cursor");
    }

    if (key !== cursorKey(projectionName, columns) || values.length !== columns.length) {
        throw new Error("the cursor belongs to another projection or sort order");
    }

    return { values, inclusive: inclusive === true };
}
