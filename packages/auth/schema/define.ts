import { newAuthServer, type SequentialInstance } from "@/server";
import type { AuthServer } from "@/server";
import type { AuthServerOptions } from "@/server/options";
import { newAuthEvents, type AuthEvents } from "./events";
import { newAuthProjections, type AuthProjections } from "./projections";
import {
    AUTH_SCOPES,
    OWNER_ROLE,
    type AuthScope,
    type RoleDefinition,
    type ScopeDefinition,
} from "./scopes";
import { parseUserFields, type UserFieldsDefinition } from "./userFields";

type TypesFor<S, R, F extends UserFieldsDefinition> = {
    scope: keyof S & string;
    codeRole: keyof R & string;
    fields: F;
};

export interface AuthDefinition<S, R, F extends UserFieldsDefinition> {
    /** to be spread into the events of `newSequential` */
    events: AuthEvents<F>;
    /** to be spread into the projections of `newSequential` */
    projections: AuthProjections<F>;
    /** all scopes, of the app and of this package */
    scopes: readonly ((keyof S & string) | AuthScope)[];
    /** the roles of the code with their scopes */
    roles: Readonly<Record<string, readonly ((keyof S & string) | AuthScope)[]>>;
    /** the server side of the auth: HTTP handlers, sessions and user management */
    server(
        sq: SequentialInstance,
        options: AuthServerOptions<TypesFor<S, R, F>>
    ): AuthServer<TypesFor<S, R, F>>;
    /** only for types */
    $types?: TypesFor<S, R, F>;
}

/**
 * Defines the users, scopes and roles of an app, and with them the events and projections they are
 * stored as.
 */
export function defineAuth<
    const S extends Record<string, ScopeDefinition> = Record<never, never>,
    const R extends Record<string, RoleDefinition<(keyof S & string) | AuthScope>> = Record<
        never,
        never
    >,
    const F extends UserFieldsDefinition = Record<never, never>,
>(
    config: {
        /** the scopes of the app. The ones of this package start with `auth:` */
        scopes?: S;
        /** roles besides `owner`, `admin` and `member`. `admin` and `member` can be replaced */
        roles?: R;
        /** additional fields of the users */
        userFields?: F;
    } = {}
): AuthDefinition<S, R, F> {
    const appScopes = config.scopes ?? ({} as S);

    for (const scope of Object.keys(appScopes)) {
        if (scope.startsWith("auth:")) {
            throw new Error(`the scope '${scope}' cannot be defined: 'auth:' is reserved`);
        }
    }

    const definitions: Record<string, ScopeDefinition> = { ...appScopes, ...AUTH_SCOPES };
    const scopes = Object.keys(definitions);
    const roles: Record<string, readonly string[]> = {
        [OWNER_ROLE]: scopes,
        admin: scopes.filter(scope => scope !== "auth:owner"),
        member: [],
    };

    for (const [name, role] of Object.entries(config.roles ?? {}) as [string, RoleDefinition][]) {
        if (name === OWNER_ROLE) {
            throw new Error(`the role '${OWNER_ROLE}' cannot be changed: it has all scopes`);
        }

        for (const scope of role.scopes) {
            if (!Object.hasOwn(definitions, scope)) {
                throw new Error(`the role '${name}' has the unknown scope '${scope}'`);
            }
            if (scope === "auth:owner") {
                throw new Error(
                    `the role '${name}' cannot have the scope 'auth:owner', only owners have it`
                );
            }
        }

        roles[name] = [...role.scopes];
    }

    const userFields = parseUserFields(config.userFields ?? {});
    const info = {
        scopes,
        assignableScopes: scopes.filter(scope => definitions[scope]!.assignable).sort(),
        roles,
        userFields,
    };

    return {
        events: newAuthEvents<F>(userFields),
        projections: newAuthProjections<F>(userFields),
        scopes: scopes as AuthDefinition<S, R, F>["scopes"],
        roles: roles as AuthDefinition<S, R, F>["roles"],
        server: (sq, options) => newAuthServer(info, sq, options),
    };
}
