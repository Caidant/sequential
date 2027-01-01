"use client";

export { newAuthReact } from "@/react/hooks";
export type { AuthAction, AuthQuery } from "@/react/hooks";
export { newAuthClient } from "@/react/client";
export type { AuthClient, AuthClientOptions, SessionState } from "@/react/client";
export { AuthError, isAuthError } from "@/shared/errors";
export type { AuthErrorCode } from "@/shared/errors";
