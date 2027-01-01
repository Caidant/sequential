type ScalarName = "String" | "ID" | "Float" | "Int" | "Boolean";

export type UserFieldType = ScalarName | `${ScalarName}|Null`;

export type UserFieldDefinition =
    | UserFieldType
    | {
          type: UserFieldType;
          /**
           * Who sets the value: "user" also the user themselves, at registration and in their
           * profile. "admin" only who has `auth:users:update`, and trusted code. Default "user"
           */
          writableBy?: "user" | "admin";
          /** whether users can be filtered and sorted by the field, default false */
          index?: boolean;
      };

export type UserFieldsDefinition = Record<string, UserFieldDefinition>;

export type TypeOfUserField<F> = F extends UserFieldType
    ? F
    : F extends { type: infer T }
      ? T
      : never;

type BaseValue<B extends string> = B extends "Float" | "Int"
    ? number
    : B extends "Boolean"
      ? boolean
      : string;

export type UserFieldValue<F> =
    TypeOfUserField<F> extends `${infer B}|Null`
        ? BaseValue<B> | null
        : BaseValue<TypeOfUserField<F> & string>;

/** the custom fields of a user */
export type UserFieldValues<F extends UserFieldsDefinition> = {
    -readonly [K in keyof F]: UserFieldValue<F[K]>;
};

/** the custom fields which a user can set themselves */
export type SelfWritableFieldValues<F extends UserFieldsDefinition> = {
    -readonly [K in keyof F as F[K] extends { writableBy: "admin" } ? never : K]?: UserFieldValue<
        F[K]
    >;
};

export interface UserFieldInfo {
    type: UserFieldType;
    base: ScalarName;
    nullable: boolean;
    writableBy: "user" | "admin";
    index: boolean;
}

/** the columns of the users, which custom fields cannot be named like */
const BASE_FIELD_NAMES = [
    "id",
    "last_serial",
    "email",
    "name",
    "roles",
    "disabled",
    "emailVerified",
    "twoFactorEnabled",
    "createdAt",
];

// reserved by Postgres, which uses the names of the fields as names of columns
const RESERVED_WORDS = new Set(
    `all analyse analyze and any array as asc asymmetric authorization between binary both case cast
    check collate collation column concurrently constraint create cross current_catalog current_date
    current_role current_schema current_time current_timestamp current_user default deferrable desc
    distinct do else end except false fetch for foreign freeze from full grant group having ilike in
    initially inner intersect into is isnull join lateral leading left like limit localtime
    localtimestamp natural not notnull null offset on only or order outer overlaps placing primary
    references returning right select session_user similar some symmetric table tablesample then to
    trailing true union unique user using variadic verbose when where window with`.split(/\s+/)
);

export function parseUserFields(fields: UserFieldsDefinition): Record<string, UserFieldInfo> {
    const result: Record<string, UserFieldInfo> = {};
    const columns = new Set(BASE_FIELD_NAMES.map(name => name.toLowerCase()));

    for (const [name, definition] of Object.entries(fields)) {
        const column = name.toLowerCase();

        if (!/^[a-zA-Z][a-zA-Z0-9_]{0,62}$/.test(name) || RESERVED_WORDS.has(column)) {
            throw new Error(
                `the user field '${name}' cannot be used as the name of a column, use letters, numbers and '_' and no reserved word of Postgres`
            );
        }

        if (columns.has(column)) {
            throw new Error(`the user field '${name}' has the name of another field of the users`);
        }
        columns.add(column);

        const type = typeof definition === "string" ? definition : definition.type;
        const match = /^(String|ID|Float|Int|Boolean)(\|Null)?$/.exec(type);

        if (!match) {
            throw new Error(`the user field '${name}' has the unsupported type '${type}'`);
        }

        result[name] = {
            type,
            base: match[1] as ScalarName,
            nullable: !!match[2],
            writableBy: typeof definition === "string" ? "user" : (definition.writableBy ?? "user"),
            index: typeof definition === "string" ? false : (definition.index ?? false),
        };
    }

    return result;
}

/** the value of a field which was never set */
export function defaultValueOf(field: UserFieldInfo) {
    if (field.nullable) {
        return null;
    }

    switch (field.base) {
        case "Int":
        case "Float":
            return 0;
        case "Boolean":
            return false;
        default:
            return "";
    }
}
