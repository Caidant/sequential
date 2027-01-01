import { act, createElement } from "react";
import { create } from "react-test-renderer";
import { afterEach, describe, expect, expectTypeOf, it } from "vitest";
import { defineEvent, defineProjection, defineQuery, newSequential } from "@/index";
import type { ProjectionEntry } from "@/index";
import type { EventSourceConstructor } from "./client";
import { newSequentialReact, skipToken } from "./hooks";
import { FAILURE_EVENT, SNAPSHOT_EVENT } from "./protocol";

const itemAdded = defineEvent({
    name: "HookItemAdded",
    payloadFields: { itemId: "ID", title: "String", rank: "Int" },
});
const items = defineProjection([itemAdded], {
    name: "hookItems",
    dataTableName: "hook_items",
    fields: { title: "String", rank: "Int" },
    index: ["rank"],
    upsert: { HookItemAdded: "itemId" },
    logic: event => ({ title: event.payloadFields.title, rank: Number(event.payloadFields.rank) }),
});
const itemsAbove = defineQuery([items], {
    name: "hookItemsAbove",
    projections: ["hookItems"],
    sql: "SELECT title FROM hook_items WHERE rank > $minRank;",
    params: { minRank: "Int" },
    result: { title: "String" },
});
const itemCount = defineQuery([items], {
    name: "hookItemCount",
    projections: ["hookItems"],
    sql: 'SELECT COUNT(*) AS "count" FROM hook_items;',
    result: { count: "Int" },
});
const sq = newSequential([itemAdded], [items], [itemsAbove, itemCount]);
type Schema = NonNullable<typeof sq.$schema>;

// lets react know that the updates are wrapped in act
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function renderHook<Result, Props = undefined>(
    hook: (props: Props) => Result,
    options?: { initialProps: Props }
) {
    const result = { current: undefined as Result };
    let props = options?.initialProps as Props;
    const Probe = () => {
        result.current = hook(props);
        return null;
    };
    let renderer: ReturnType<typeof create>;
    act(() => {
        renderer = create(createElement(Probe));
    });

    return {
        result,
        rerender: (next?: Props) => {
            props = next ?? props;
            act(() => renderer.update(createElement(Probe)));
        },
        unmount: () => act(() => renderer.unmount()),
    };
}

class FakeEventSource extends EventTarget {
    static instances: FakeEventSource[] = [];
    readonly CLOSED = 2;
    readyState = 1;

    readonly url: string;

    constructor(url: string) {
        super();
        this.url = url;
        FakeEventSource.instances.push(this);
    }

    close() {
        this.readyState = this.CLOSED;
    }

    emit(event: string, data: unknown) {
        act(() => {
            this.dispatchEvent(new MessageEvent(event, { data: JSON.stringify(data) }));
        });
    }

    snapshot(data: unknown) {
        this.emit(SNAPSHOT_EVENT, data);
    }

    get request() {
        return JSON.parse(new URL(this.url, "http://localhost").searchParams.get("request")!);
    }
}

const { useById, usePaginated, useAll, useEvents, useQueryAll, useQueryPaginated } =
    newSequentialReact<typeof sq>({
        url: "/api/sub",
        EventSource: FakeEventSource as unknown as EventSourceConstructor,
    });

const sources = () => FakeEventSource.instances;
const open = () => sources().filter(source => source.readyState !== source.CLOSED);

afterEach(() => {
    FakeEventSource.instances = [];
});

describe("hooks", () => {
    it("is loading until the first snapshot, then shows every new one", () => {
        const { result } = renderHook(() => useById("hookItems", "i1"));
        expect(result.current).toEqual({ status: "loading" });

        sources()[0]!.snapshot({ id: "i1", title: "a", rank: 1 });
        expect(result.current).toEqual({
            status: "ready",
            data: { id: "i1", title: "a", rank: 1 },
        });

        sources()[0]!.snapshot(null);
        expect(result.current).toEqual({ status: "ready", data: null });
    });

    it("fails without subscribing if a value of the filter is undefined", () => {
        const missing = undefined as unknown as number;

        // JSON has no undefined, the server would get a filter which matches everything
        for (const params of [
            { filter: { rank: missing as unknown as { gt: number } } },
            { filter: { rank: { eq: missing } } },
            { filter: { rank: { gt: 1, lt: missing } } },
            { additionalFilters: [{ rank: { eq: missing } }] },
        ]) {
            const failed = {
                status: "error",
                error: expect.objectContaining({ message: expect.stringContaining("'rank'") }),
            };
            expect(renderHook(() => useAll("hookItems", params)).result.current).toEqual(failed);
            expect(renderHook(() => usePaginated("hookItems", params)).result.current).toEqual(
                failed
            );
            expect(renderHook(() => useById("hookItems", "i1", params)).result.current).toEqual(
                failed
            );
        }

        expect(sources()).toEqual([]);
    });

    it("subscribes once the filter has its value, and stops if it is lost again", () => {
        const { result, rerender } = renderHook(
            ({ filter }: { filter: object }) => useAll("hookItems", { filter }),
            { initialProps: { filter: { rank: undefined } as object } }
        );
        expect(result.current.status).toBe("error");

        // the same JSON as before, but without a filter on purpose
        rerender({ filter: {} });
        expect(open()).toHaveLength(1);
        sources()[0]!.snapshot([]);
        expect(result.current).toEqual({ status: "ready", data: [] });

        rerender({ filter: { rank: undefined } });
        expect(result.current.status).toBe("error");
        expect(open()).toEqual([]);
    });

    it("keeps the same error while nothing changes, so that effects can depend on it", () => {
        const { result, rerender } = renderHook(() =>
            useAll("hookItems", { filter: { rank: { eq: undefined as unknown as number } } })
        );
        const { error } = result.current;
        rerender();

        expect(error).toBeInstanceOf(Error);
        expect(result.current.error).toBe(error);
    });

    it("subscribes with the kind, the projection and the params", () => {
        renderHook(() => useById("hookItems", "i1", { metadata: "all" }));
        renderHook(() => usePaginated("hookItems", { pagination: { perPage: 5 } }));
        renderHook(() => useAll("hookItems", { filter: { rank: { gt: 1 } } }));

        expect(sources().map(source => source.url.startsWith("/api/sub?request="))).toEqual([
            true,
            true,
            true,
        ]);
        expect(sources().map(source => source.request)).toEqual([
            { kind: "byId", projectionName: "hookItems", id: "i1", params: { metadata: "all" } },
            {
                kind: "paginated",
                projectionName: "hookItems",
                params: { pagination: { perPage: 5 } },
            },
            { kind: "all", projectionName: "hookItems", params: { filter: { rank: { gt: 1 } } } },
        ]);
    });

    it("subscribes to the events of an entry, and shows their pages", () => {
        const { result } = renderHook(() =>
            useEvents("hookItems", "i1", { limit: 10, direction: "asc" })
        );
        expect(result.current).toEqual({ status: "loading" });
        expect(sources()[0]!.request).toEqual({
            kind: "events",
            projectionName: "hookItems",
            id: "i1",
            params: { limit: 10, direction: "asc" },
        });

        const page = {
            events: [{ serial: 1, name: "HookItemAdded", payloadFields: {}, createdAt: null }],
            next: null,
        };
        sources()[0]!.snapshot(page);
        expect(result.current).toEqual({ status: "ready", data: page });
    });

    it("does not subscribe to the events of a skipped id, and subscribes again for another", () => {
        const { result, rerender } = renderHook(
            ({ id }: { id: string | typeof skipToken }) => useEvents("hookItems", id),
            { initialProps: { id: skipToken as string | typeof skipToken } }
        );
        expect(sources()).toHaveLength(0);
        expect(result.current).toEqual({ status: "loading" });

        rerender({ id: "i1" });
        sources()[0]!.snapshot({ events: [], next: null });
        rerender({ id: "i2" });

        expect(open().map(source => source.request.id)).toEqual(["i2"]);
        expect(result.current).toEqual({ status: "loading" });
    });

    it("has the types of the events", () => {
        // only checked by the compiler
        const types = () => {
            const page = useEvents("hookItems", "i1");
            expectTypeOf(page.data?.next).toEqualTypeOf<number | null | undefined>();
            expectTypeOf(page.data?.events[0]?.name).toEqualTypeOf<"HookItemAdded" | undefined>();
            expectTypeOf(page.data?.events[0]?.serial).toEqualTypeOf<number | undefined>();
            // @ts-expect-error unknown projection
            useEvents("unknown", "i1");
        };
        expect(types).toBeTypeOf("function");
    });

    it("subscribes to a query with its params, and shows its rows", () => {
        const { result } = renderHook(() =>
            useQueryAll("hookItemsAbove", { params: { minRank: 2 } })
        );
        expect(result.current).toEqual({ status: "loading" });
        renderHook(() => useQueryAll("hookItemCount"));
        renderHook(() =>
            useQueryPaginated("hookItemsAbove", {
                params: { minRank: 1 },
                pagination: { perPage: 5, page: 2 },
            })
        );
        renderHook(() => useQueryPaginated("hookItemCount"));

        expect(sources().map(source => source.request)).toEqual([
            { kind: "queryAll", queryName: "hookItemsAbove", params: { minRank: 2 } },
            { kind: "queryAll", queryName: "hookItemCount" },
            {
                kind: "queryPaginated",
                queryName: "hookItemsAbove",
                params: { minRank: 1 },
                pagination: { perPage: 5, page: 2 },
            },
            { kind: "queryPaginated", queryName: "hookItemCount" },
        ]);

        sources()[0]!.snapshot([{ title: "a" }]);
        expect(result.current).toEqual({ status: "ready", data: [{ title: "a" }] });
    });

    it("does not subscribe to a skipped query", () => {
        const { result, rerender } = renderHook(
            ({ skip }: { skip: boolean }) => ({
                all: useQueryAll("hookItemsAbove", skip ? skipToken : { params: { minRank: 1 } }),
                page: useQueryPaginated(
                    "hookItemsAbove",
                    skip ? skipToken : { params: { minRank: 1 } }
                ),
            }),
            { initialProps: { skip: true } }
        );
        expect(sources()).toHaveLength(0);
        expect(result.current.all).toEqual({ status: "loading" });
        expect(result.current.page).toEqual({ status: "loading" });

        rerender({ skip: false });
        expect(sources()).toHaveLength(2);
    });

    it("has the types of the queries", () => {
        // only checked by the compiler
        const types = () => {
            const rows = useQueryAll("hookItemsAbove", { params: { minRank: 1 } });
            expectTypeOf(rows.data).toEqualTypeOf<{ title: string }[] | undefined>();
            expectTypeOf(useQueryAll("hookItemCount").data).toEqualTypeOf<
                { count: number }[] | undefined
            >();
            useQueryAll("hookItemCount", skipToken);

            const page = useQueryPaginated("hookItemsAbove", {
                params: { minRank: 1 },
                pagination: { perPage: 10 },
            });
            expectTypeOf(page.data?.data).toEqualTypeOf<{ title: string }[] | undefined>();
            expectTypeOf(page.data?.pagination.total).toEqualTypeOf<number | undefined>();
            useQueryPaginated("hookItemCount", { pagination: { page: 2 } });
            useQueryPaginated("hookItemsAbove", skipToken);

            // @ts-expect-error the query needs its params
            useQueryAll("hookItemsAbove");
            // @ts-expect-error the query needs its params
            useQueryPaginated("hookItemsAbove", { pagination: {} });
            // @ts-expect-error wrong type of a param
            useQueryAll("hookItemsAbove", { params: { minRank: "1" } });
            // @ts-expect-error unknown query
            useQueryAll("unknown");
        };

        expect(types).toBeTypeOf("function");
    });

    it("is an error if the subscription failed", () => {
        const { result } = renderHook(() => useAll("hookItems"));

        sources()[0]!.emit(FAILURE_EVENT, { message: "no access" });

        expect(result.current.status).toBe("error");
        expect(result.current.error).toEqual(new Error("no access"));
    });

    it("is an error if the server rejected the request", () => {
        const { result } = renderHook(() => useAll("hookItems"));

        act(() => {
            sources()[0]!.close();
            sources()[0]!.dispatchEvent(new Event("error"));
        });

        expect(result.current.status).toBe("error");
    });

    it("keeps the data while the connection is lost and reconnecting", () => {
        const { result } = renderHook(() => useAll("hookItems"));
        sources()[0]!.snapshot([]);

        act(() => {
            sources()[0]!.readyState = 0; // connecting again
            sources()[0]!.dispatchEvent(new Event("error"));
        });
        expect(result.current).toEqual({ status: "ready", data: [] });

        sources()[0]!.snapshot([{ id: "i1" }]);
        expect(result.current).toEqual({ status: "ready", data: [{ id: "i1" }] });
    });

    it("subscribes again for other params, without showing the data of the old ones", () => {
        const { result, rerender } = renderHook(({ id }) => useById("hookItems", id), {
            initialProps: { id: "i1" },
        });
        sources()[0]!.snapshot({ id: "i1", title: "a", rank: 1 });

        rerender({ id: "i2" });

        expect(result.current).toEqual({ status: "loading" });
        expect(sources()).toHaveLength(2);
        expect(open()).toEqual([sources()[1]]);
        expect(sources()[1]!.request.id).toBe("i2");

        // a late message of the old subscription is not the data of the new one
        sources()[0]!.snapshot({ id: "i1", title: "late", rank: 9 });
        expect(result.current).toEqual({ status: "loading" });

        sources()[1]!.snapshot({ id: "i2", title: "b", rank: 2 });
        expect(result.current.data).toEqual({ id: "i2", title: "b", rank: 2 });
    });

    it("stays subscribed if the params are new objects with the same content", () => {
        const { result, rerender } = renderHook(() =>
            useAll("hookItems", { filter: { rank: { gt: 1 } }, sort: [{ field: "rank" }] })
        );
        sources()[0]!.snapshot([]);

        rerender();
        rerender();

        expect(sources()).toHaveLength(1);
        expect(result.current).toEqual({ status: "ready", data: [] });
    });

    it("does not subscribe while skipped, and does once there is something to read", () => {
        const { result, rerender } = renderHook(
            ({ id }: { id: string | typeof skipToken }) => ({
                byId: useById("hookItems", id),
                page: usePaginated("hookItems", id === skipToken ? skipToken : {}),
                all: useAll("hookItems", id === skipToken ? skipToken : {}),
            }),
            { initialProps: { id: skipToken as string | typeof skipToken } }
        );
        expect(sources()).toHaveLength(0);
        expect(result.current.byId).toEqual({ status: "loading" });
        expect(result.current.page).toEqual({ status: "loading" });
        expect(result.current.all).toEqual({ status: "loading" });

        rerender({ id: "i1" });
        expect(sources()).toHaveLength(3);
        sources()[0]!.snapshot(null);
        expect(result.current.byId).toEqual({ status: "ready", data: null });

        // back to nothing: the subscription ends and the old data is not shown
        rerender({ id: skipToken });
        expect(open()).toHaveLength(0);
        expect(result.current.byId).toEqual({ status: "loading" });
    });

    it("unsubscribes when unmounted", () => {
        const { unmount } = renderHook(() => useAll("hookItems"));
        expect(open()).toHaveLength(1);

        unmount();

        expect(open()).toHaveLength(0);
    });

    it("has the types of the reads", () => {
        // only checked by the compiler, hooks cannot be called outside of a component
        const types = () => {
            const byId = useById("hookItems", "i1", { metadata: "all" });
            const page = usePaginated("hookItems", {
                sort: [{ field: "rank", direction: "desc" }],
            });
            const all = useAll("hookItems");

            expectTypeOf(all.data?.[0]?.rank).toEqualTypeOf<number | undefined>();
            expectTypeOf(byId.data).toEqualTypeOf<
                ProjectionEntry<Schema, "hookItems", "all"> | null | undefined
            >();
            expectTypeOf(page.data?.pagination.nextCursor).toEqualTypeOf<
                string | null | undefined
            >();

            // @ts-expect-error unknown projection
            useAll("unknown");
        };

        expect(types).toBeTypeOf("function");
    });
});
