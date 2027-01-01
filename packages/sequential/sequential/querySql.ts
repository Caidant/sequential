const isIdentifierStart = (char: string | undefined) => !!char && /[A-Za-z_]/.test(char);
const isIdentifierPart = (char: string | undefined) => !!char && /[A-Za-z0-9_]/.test(char);

/** the end of the quoted text, comment, ... which starts at `start` */
function skipQuoted(sql: string, start: number) {
    const char = sql[start]!;

    if (char === "'" || char === '"') {
        for (let i = start + 1; i < sql.length; i++) {
            if (sql[i] === char) {
                // a doubled quote is part of the text
                if (sql[i + 1] === char) {
                    i++;
                } else {
                    return i + 1;
                }
            }
        }
        return sql.length;
    }

    if (sql.startsWith("--", start)) {
        const end = sql.indexOf("\n", start);
        return end < 0 ? sql.length : end + 1;
    }

    // postgres allows nested comments
    let depth = 0;
    for (let i = start; i < sql.length; i++) {
        if (sql.startsWith("/*", i)) {
            depth++;
            i++;
        } else if (sql.startsWith("*/", i) && --depth === 0) {
            return i + 2;
        }
    }
    return sql.length;
}

/**
 * Replaces the `$name` params by the positional ones of postgres, which is what the database
 * takes. Text in quotes and comments is left alone.
 *
 * @param placeholder what a param is replaced by, instead of its position
 * @returns the sql, and the names of the params in the order of their position
 * @throws if the sql uses positional params or dollar quotes, which cannot be told from `$name`
 */
export function compileQuerySql(sql: string, placeholder = (position: number) => `$${position}`) {
    const names: string[] = [];
    let text = "";

    for (let i = 0; i < sql.length;) {
        const char = sql[i]!;

        if (char === "'" || char === '"' || sql.startsWith("--", i) || sql.startsWith("/*", i)) {
            const end = skipQuoted(sql, i);
            text += sql.slice(i, end);
            i = end;
        } else if (char === "$") {
            const next = sql[i + 1];

            if (next !== undefined && /[0-9]/.test(next)) {
                throw new Error("positional params like $1 are not supported, use $name");
            }
            if (next === "$") {
                throw new Error("dollar-quoted strings are not supported, use '…'");
            }
            if (!isIdentifierStart(next)) {
                text += char;
                i++;
                continue;
            }

            let end = i + 1;
            while (isIdentifierPart(sql[end])) {
                end++;
            }
            if (sql[end] === "$") {
                throw new Error("dollar-quoted strings are not supported, use '…'");
            }

            const name = sql.slice(i + 1, end);
            let position = names.indexOf(name) + 1;
            if (!position) {
                position = names.push(name);
            }
            text += placeholder(position);
            i = end;
        } else {
            text += char;
            i++;
        }
    }

    return { text, names };
}
