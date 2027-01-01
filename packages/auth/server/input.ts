import { type UserFieldInfo } from "@/schema/userFields";
import { AuthError } from "@/shared/errors";
import type { Config } from "./config";

// What comes from clients is checked here: the types of the API are no guarantee for it.

const invalid = (message: string) => new AuthError("invalid_request", message);

export function asObject(value: unknown): Record<string, unknown> {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw invalid("the input has to be an object");
    }

    return value as Record<string, unknown>;
}

export function asString(value: unknown, name: string, maxLength = 10_000): string {
    if (typeof value !== "string" || !value || value.length > maxLength) {
        throw invalid(`'${name}' has to be a string of 1 to ${maxLength} characters`);
    }

    return value;
}

export function asOptionalString(value: unknown, name: string) {
    return value === undefined || value === null || value === "" ? null : asString(value, name);
}

export function normalizeEmail(value: unknown): string {
    const email = typeof value === "string" ? value.trim().normalize("NFC").toLowerCase() : "";

    if (email.length > 254 || !/^[^\s@,;<>"]+@[^\s@,;<>"]+$/.test(email)) {
        throw invalid("'email' has to be an email address");
    }

    return email;
}

const MAX_PASSWORD_LENGTH = 512;

export function asNewPassword(config: Config, value: unknown): string {
    if (typeof value !== "string") {
        throw invalid("'password' has to be a string");
    }

    if (value.length < config.minPasswordLength || value.length > MAX_PASSWORD_LENGTH) {
        throw new AuthError(
            "weak_password",
            `the password has to have ${config.minPasswordLength} to ${MAX_PASSWORD_LENGTH} characters`
        );
    }

    return value;
}

/** a password which is checked against a stored one, whatever the rules are today */
export function asGivenPassword(value: unknown): string {
    if (typeof value !== "string" || !value || value.length > MAX_PASSWORD_LENGTH) {
        throw new AuthError("invalid_credentials");
    }

    return value;
}

export function asName(value: unknown): string | null {
    if (value === undefined || value === null) {
        return null;
    }

    if (typeof value !== "string" || value.length > 200) {
        throw invalid("'name' has to be a string of at most 200 characters, or null");
    }

    return value.trim() || null;
}

export function asRoles(value: unknown): string[] {
    if (
        !Array.isArray(value) ||
        value.length > 100 ||
        !value.every((role): role is string => typeof role === "string" && !!role)
    ) {
        throw invalid("'roles' has to be an array of roles");
    }

    return [...new Set(value)];
}

export function asScopes(value: unknown): string[] {
    if (
        !Array.isArray(value) ||
        value.length > 1000 ||
        !value.every((scope): scope is string => typeof scope === "string" && !!scope)
    ) {
        throw invalid("'scopes' has to be an array of scopes");
    }

    return [...new Set(value)].sort();
}

function isValueOf(field: UserFieldInfo, value: unknown) {
    if (value === null) {
        return field.nullable;
    }

    switch (field.base) {
        case "Int":
            return Number.isSafeInteger(value);
        case "Float":
            return Number.isFinite(value);
        case "Boolean":
            return typeof value === "boolean";
        default:
            return typeof value === "string" && value.length <= 10_000;
    }
}

/**
 * The custom fields of a user from an input.
 *
 * @param as "user" rejects the fields which only admins set
 * @param complete whether it is a new user, who needs the fields a user has to fill in
 */
export function asUserFields(
    config: Config,
    value: unknown,
    as: "user" | "admin"
): Record<string, unknown> {
    if (value === undefined || value === null) {
        return {};
    }

    const fields = asObject(value);
    const result: Record<string, unknown> = {};

    for (const [name, entry] of Object.entries(fields)) {
        if (entry === undefined) {
            continue;
        }

        const field = Object.hasOwn(config.definition.userFields, name)
            ? config.definition.userFields[name]
            : undefined;

        if (!field) {
            throw invalid(`'fields.${name}' is not a field of the users`);
        }

        if (as === "user" && field.writableBy === "admin") {
            throw new AuthError("forbidden", `'fields.${name}' can only be set by admins`);
        }

        if (!isValueOf(field, entry)) {
            throw invalid(`'fields.${name}' has to be a '${field.type}'`);
        }

        result[name] = entry;
    }

    return result;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** the ids of users, sessions, invitations and runtime roles are UUIDs */
export function asId(value: unknown, name: string): string {
    if (typeof value !== "string" || !UUID.test(value)) {
        throw invalid(`'${name}' has to be an id`);
    }

    return value;
}
