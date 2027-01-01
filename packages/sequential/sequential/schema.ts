import type { EventField } from "@/schema/types/event";
import type { FileFieldType } from "@/schema/types/file";
import type { ProjectionField } from "@/schema/types/projection";

export function isNullable(field: EventField | ProjectionField<string>) {
    if (typeof field === "string") {
        return field.includes("|Null");
    }

    return !!field.nullable;
}

export function isUndefinable(field: EventField) {
    if (typeof field === "string") {
        return field.includes("|Undefined");
    }

    return !!field.undefinable;
}

export function isFileField(field: ProjectionField<string>): field is FileFieldType {
    return field === "File" || field === "File|Null";
}

/** objects and arrays are stored as JSONB, scalars and references as plain columns */
export function isJsonbBackedField(fieldType: ProjectionField<string>) {
    return typeof fieldType !== "string" && !("projection" in fieldType);
}
