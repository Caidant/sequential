export type ScalarName = "String" | "ID" | "Float" | "Int" | "Boolean";

export type ScalarModifier = "Null" | "Undefined";

export type Scalar =
    ScalarName | `${ScalarName}|${ScalarModifier}` | `${ScalarName}|Null|Undefined`;

export type ProjectionScalar = ScalarName | `${ScalarName}|Null`;

type ScalarBaseValue<B extends string> = B extends "Float" | "Int"
    ? number
    : B extends "Boolean"
      ? boolean
      : string;

export type ScalarValue<S extends string> = S extends `${infer B}|${infer Mods}`
    ? | ScalarBaseValue<B>
      | (Mods extends `${string}Null${string}` ? null : never)
      | (Mods extends `${string}Undefined${string}` ? undefined : never)
    : ScalarBaseValue<S>;

export type NullOrUndefinedFieldValue<F, T> =
    | T
    | (F extends { nullable: true } ? null : never)
    | (F extends { undefinable: true } ? undefined : never);

export type Nullable = {
    nullable?: true;
};

export type NullOrUndefined = Nullable & {
    undefinable?: true;
};
