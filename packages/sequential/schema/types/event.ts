import type { NullOrUndefined, NullOrUndefinedFieldValue, Scalar, ScalarValue } from "./base";
import type { EventPermissions } from "./permission";

export type EventFieldObject = NullOrUndefined & {
    data: {
        [key: string]: EventField;
    };
    elementType?: never;
};

export type EventFieldArray = NullOrUndefined & {
    data?: never;
    elementType: EventField;
};

export type EventField = Scalar | EventFieldObject | EventFieldArray;

export type EventFieldValue<F> = F extends Scalar
    ? ScalarValue<F>
    : F extends EventFieldObject
      ? NullOrUndefinedFieldValue<F, { [K in keyof F["data"]]: EventFieldValue<F["data"][K]> }>
      : F extends EventFieldArray
        ? NullOrUndefinedFieldValue<F, EventFieldValue<F["elementType"]>[]>
        : unknown;

export type EventPayload<Fields extends Record<string, EventField>> = {
    [K in keyof Fields]: EventFieldValue<Fields[K]>;
};

export type EventPayloadOf<E> =
    E extends Event<infer N, infer F> ? { name: N; payloadFields: EventPayload<F> } : never;

// like EventFieldValue, but readonly as fallbacks are inferred as const. The depth is limited, as
// the compiler cannot tell that the recursion ends while it infers the event
type FallbackDepth = [never, 0, 1, 2, 3, 4];

type EventFallbackValue<F, D extends number = 5> = [D] extends [never]
    ? unknown
    : F extends Scalar
      ? ScalarValue<F>
      : F extends { elementType: infer E }
        ? NullOrUndefinedFieldValue<F, readonly EventFallbackValue<E, FallbackDepth[D]>[]>
        : F extends { data: infer Data }
          ? NullOrUndefinedFieldValue<
                F,
                { readonly [K in keyof Data]: EventFallbackValue<Data[K], FallbackDepth[D]> }
            >
          : unknown;

type IdFieldNames<Fields extends Record<string, EventField>> = {
    [K in keyof Fields & string]: Fields[K] extends "ID" ? K : never;
}[keyof Fields & string];

/** the payload fields which contain personal data */
export type EventGdpr<Fields extends Record<string, EventField>> = {
    [K in keyof Fields]?: {
        /** the field with the id of who the data belongs to */
        owner: Exclude<IdFieldNames<Fields>, K>;
        /** replaces the value in the stored event once it is invalidated */
        fallback: EventFallbackValue<Fields[K]>;
    };
};

export type StoredEventGdpr = Readonly<
    Record<string, { readonly owner: string; readonly fallback: unknown } | undefined>
>;

export interface Event<EventName extends string, Fields extends Record<string, EventField>> {
    name: EventName;
    payloadFields: Fields;
    /** without permissions only superusers can publish the event */
    permissions?: EventPermissions;
    /** the payload fields which contain personal data, they are replaced on invalidation */
    gdpr?: StoredEventGdpr;
}
