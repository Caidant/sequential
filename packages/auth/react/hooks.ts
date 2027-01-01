import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AuthError, isAuthError } from "@/shared/errors";
import type { AuthEndpoint, ScopeOf, TypesOf } from "@/shared/types";
import {
    newAuthClient,
    type AuthClientOptions,
    type GetPath,
    type InputOf,
    type OutputOf,
    type PostPath,
    type SessionState,
} from "./client";

/** an endpoint which changes something */
export interface AuthAction<Input, Output> {
    /** resolves to null if it failed, the reason is in `error` */
    run: (...args: Input extends void ? [] : [input: Input]) => Promise<Output | null>;
    pending: boolean;
    error: AuthError | null;
    reset: () => void;
}

/** an endpoint which reads something */
export interface AuthQuery<Output> {
    data: Output | null;
    loading: boolean;
    error: AuthError | null;
    reload: () => Promise<void>;
}

const serverState = { status: "loading", session: null, error: null } as const;

function asAuthError(error: unknown) {
    return isAuthError(error) ? error : new AuthError("internal_error", String(error));
}

export function newAuthReact<Definition>(options: AuthClientOptions = {}) {
    type T = TypesOf<Definition>;

    const client = newAuthClient<T>(options);

    function useSession() {
        const state = useSyncExternalStore(
            client.subscribe,
            client.getState,
            () => serverState as SessionState<T>
        );

        return useMemo(
            () => ({
                ...state,
                user: state.session?.user ?? null,
                /** for what to show only, the server decides what is allowed */
                hasScope: (scope: ScopeOf<T>) => state.session?.scopes.includes(scope) ?? false,
                refresh: client.refresh,
            }),
            [state]
        );
    }

    function action<P extends PostPath>(path: P) {
        return function useAction(): AuthAction<
            InputOf<T, P>,
            OutputOf<T, `POST ${P}` & AuthEndpoint>
        > {
            const [pending, setPending] = useState(0);
            const [error, setError] = useState<AuthError | null>(null);

            const run = useCallback(async (...args: unknown[]) => {
                setPending(count => count + 1);
                setError(null);

                try {
                    return await (client.post as (path: P, input: unknown) => Promise<any>)(
                        path,
                        args[0]
                    );
                } catch (caught) {
                    setError(asAuthError(caught));
                    return null;
                } finally {
                    setPending(count => count - 1);
                }
            }, []);
            const reset = useCallback(() => setError(null), []);

            return { run, pending: pending > 0, error, reset };
        };
    }

    function query<P extends GetPath>(path: P) {
        return function useQuery(): AuthQuery<OutputOf<T, `GET ${P}` & AuthEndpoint>> {
            const [data, setData] = useState<any>(null);
            const [loading, setLoading] = useState(true);
            const [error, setError] = useState<AuthError | null>(null);
            const latest = useRef(0);

            const reload = useCallback(async () => {
                const id = ++latest.current;
                setLoading(true);

                try {
                    const result = await client.get(path);
                    if (id === latest.current) {
                        setData(result);
                        setError(null);
                    }
                } catch (caught) {
                    if (id === latest.current) {
                        setError(asAuthError(caught));
                    }
                } finally {
                    if (id === latest.current) {
                        setLoading(false);
                    }
                }
            }, []);

            useEffect(() => {
                void reload();
                return () => {
                    // a counter and no element: its latest value is the one to change
                    // oxlint-disable-next-line react/exhaustive-deps
                    latest.current++;
                };
            }, [reload]);

            return { data, loading, error, reload };
        };
    }

    return {
        client,
        ssoUrl: client.ssoUrl,

        useSession,
        useProviders: query("providers"),
        useSessions: query("sessions"),
        useIdentities: query("identities"),
        useRoles: query("roles"),
        useFirstUser: query("first-user"),
        useCreateFirstUser: action("first-user"),

        useLogin: action("login"),
        useLogout: action("logout"),
        useLogoutAll: action("logout-all"),
        useRevokeSession: action("sessions/revoke"),

        useRegister: action("register"),
        useConfirmRegistration: action("register/confirm"),

        useForgotPassword: action("password/forgot"),
        useResetPassword: action("password/reset"),
        useChangePassword: action("password/change"),

        useChangeEmail: action("email/change"),
        useConfirmEmail: action("email/confirm"),
        useUpdateProfile: action("profile"),

        useVerifyTwoFactor: action("2fa/verify"),
        useSetupTwoFactor: action("2fa/setup"),
        useEnableTwoFactor: action("2fa/enable"),
        useDisableTwoFactor: action("2fa/disable"),
        useRegenerateRecoveryCodes: action("2fa/recovery-codes"),

        useLinkProvider: action("sso/link"),
        useUnlinkProvider: action("sso/unlink"),

        useInvite: action("invites"),
        useRevokeInvite: action("invites/revoke"),
        useLookupInvite: action("invites/lookup"),
        useAcceptInvite: action("invites/accept"),

        useUpdateUser: action("users/update"),
        useSetUserRoles: action("users/roles"),
        useDisableUser: action("users/disable"),
        useEnableUser: action("users/enable"),
        useDeleteUser: action("users/delete"),

        useCreateRole: action("roles"),
        useUpdateRole: action("roles/update"),
        useDeleteRole: action("roles/delete"),
    };
}
