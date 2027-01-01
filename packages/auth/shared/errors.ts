/** why a call failed. The status of the HTTP response follows from it */
const ERRORS = {
    email_mismatch: {
        status: 403,
        message: "the address of the account is not the one which was invited",
    },
    invalid_request: { status: 400, message: "the request is invalid" },
    invalid_credentials: { status: 401, message: "email or password is wrong" },
    invalid_code: { status: 401, message: "the code is wrong or was used already" },
    invalid_token: { status: 400, message: "the link is invalid, expired or was used already" },
    unauthenticated: { status: 401, message: "not logged in" },
    reauthentication_required: {
        status: 403,
        message: "confirm with your password or a code, or log in again",
    },
    forbidden: { status: 403, message: "not allowed" },
    two_factor_enforced: {
        status: 403,
        message: "two-factor authentication is required for this user and cannot be turned off",
    },
    first_user_closed: {
        status: 403,
        message: "the first user can only be registered while there never was one",
    },
    csrf: { status: 403, message: "the request was not sent by this app" },
    registration_closed: { status: 403, message: "registration is by invitation only" },
    email_not_verified: { status: 403, message: "the provider has not verified the email address" },
    user_disabled: { status: 403, message: "the user is disabled" },
    not_found: { status: 404, message: "not found" },
    unknown_tenant: { status: 404, message: "unknown tenant" },
    user_not_found: { status: 404, message: "the user does not exist" },
    role_not_found: { status: 404, message: "the role does not exist" },
    invite_not_found: { status: 404, message: "the invitation does not exist" },
    session_not_found: { status: 404, message: "the session does not exist" },
    provider_not_found: { status: 404, message: "the provider is not configured" },
    method_not_allowed: { status: 405, message: "method not allowed" },
    email_taken: { status: 409, message: "a user with this email address exists already" },
    account_exists: {
        status: 409,
        message: "a user with this email address exists already, log in and link the provider",
    },
    identity_in_use: {
        status: 409,
        message: "the account of the provider belongs to another user",
    },
    last_owner: { status: 409, message: "the last owner cannot be removed, demoted or disabled" },
    last_login_method: { status: 409, message: "the last way to log in cannot be removed" },
    role_name_taken: { status: 409, message: "a role with this name exists already" },
    two_factor_already_enabled: { status: 409, message: "two-factor authentication is on already" },
    two_factor_not_enabled: { status: 409, message: "two-factor authentication is not on" },
    two_factor_not_set_up: { status: 409, message: "two-factor authentication was not set up" },
    tenant_exists: { status: 409, message: "the tenant has users already" },
    password_not_set: { status: 409, message: "the user has no password, reset it by email" },
    weak_password: { status: 400, message: "the password is too short or too long" },
    scope_not_assignable: { status: 400, message: "the scope cannot be assigned to a role" },
    sso_failed: { status: 400, message: "the login with the provider failed" },
    payload_too_large: { status: 413, message: "the request is too large" },
    unsupported_media_type: { status: 415, message: "the content type has to be application/json" },
    rate_limited: { status: 429, message: "too many attempts, try again later" },
    email_failed: { status: 502, message: "the email could not be sent" },
    internal_error: { status: 500, message: "something went wrong" },
    network_error: { status: 0, message: "the server could not be reached" },
} as const;

export type AuthErrorCode = keyof typeof ERRORS;

/**
 * A failure which the user of the app may know about. Everything else is answered as
 * `internal_error`. Check the `code`, the message is for developers.
 */
export class AuthError extends Error {
    override name = "AuthError";

    readonly code: AuthErrorCode;
    /** for `rate_limited`: how many seconds to wait */
    readonly retryAfter?: number;

    constructor(
        code: AuthErrorCode,
        message: string = ERRORS[code]?.message ?? code,
        retryAfter?: number
    ) {
        super(message);
        this.code = code;
        this.retryAfter = retryAfter;
    }

    get status(): number {
        return ERRORS[this.code]?.status ?? 500;
    }
}

export function isAuthError(error: unknown): error is AuthError {
    // also an instance of another copy of this module, e.g. of another bundle
    return error instanceof Error && error.name === "AuthError" && "code" in error;
}
