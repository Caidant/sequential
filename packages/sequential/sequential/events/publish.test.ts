import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { projectionDataById } from "@/sequential/data";
import { migrate } from "@/sequential/db/migration";
import { runInTransaction } from "@/sequential/db/postgres";
import { createDataTables } from "@/sequential/deploy/dataTables";
import { promote, rollback } from "@/sequential/deploySchema";
import { storeSchema } from "@/sequential/persistence/schema";
import type { DeploymentSchema, Projection } from "@/sequential/types";
import { validateSchema } from "@/sequential/validate/schema";
import { command, publishEvent } from "./publish";
import { ensureTenant } from "./tenant";
import { handleEventWebhook } from "./webhook";

const root = { superuser: true } as const;
const tenantId = "test-publish";
const tenantDb = `s_${tenantId}`;
const otherId = "test-publish-other";

const list = (name: string): Projection => ({
    name,
    dataTableName: name,
    fields: { titles: { elementType: "String" } },
    upsert: { PubAdded: "listId" },
    delete: { PubRemoved: "listId" },
    logic: (event: any, current: any) => ({
        titles: [...(current?.titles ?? []), event.payloadFields.title],
    }),
});

const events: DeploymentSchema["events"] = [
    { name: "PubAdded", payloadFields: { listId: "ID", title: "String" } },
    { name: "PubRemoved", payloadFields: { listId: "ID" } },
];
// the publishing deployment
const schema: DeploymentSchema = { events, projections: [list("pub_lists")] };
// another deployment with a table which only it can write to
const otherSchema: DeploymentSchema = {
    events,
    projections: [list("pub_lists"), list("pub_other")],
};

type Scope = Parameters<Parameters<typeof command>[3]>[0];

const added = (title: string, listId = "l1") => ({
    name: "PubAdded",
    payloadFields: { listId, title },
});
const publish = (title: string, listId?: string) =>
    publishEvent(schema, tenantId, root, added(title, listId));
const read = async (table: string, id = "l1") =>
    (
        (await projectionDataById(otherSchema, tenantId, root, table, id)) as {
            titles: string[];
        } | null
    )?.titles ?? null;

async function eventCount() {
    return await runInTransaction(tenantDb, async db => {
        const result = await db.query("SELECT COUNT(*) AS count FROM event;");
        return Number(result.rows[0].count);
    });
}

/** the webhook of the other deployment */
const receiver = vi.fn(async (url: string, init: RequestInit) => {
    try {
        return await handleEventWebhook(otherSchema, new Request(url, init));
    } catch {
        return new Response(null, { status: 500 });
    }
});

async function deployOther(promoted: boolean) {
    await runInTransaction("sequential", async db => {
        await storeSchema(db, otherSchema, otherId, "http://localhost/webhook");
        await db.query("UPDATE deployment SET promoted = $2 WHERE id = $1;", [otherId, promoted]);
    });
}

async function cleanUp() {
    await runInTransaction("sequential", async db => {
        await db.query("DELETE FROM deployment WHERE id = $1;", [otherId]);
        await db.query("DELETE FROM projection_deployment_done WHERE tenant_id = $1;", [tenantId]);
        await db.query("DELETE FROM tenant WHERE id = $1;", [tenantId]);
    });
}

describe("publishEvent", () => {
    beforeAll(async () => {
        vi.stubEnv("SEQUENTIAL_WEBHOOK_SECRET", "test-secret-which-is-long-enough!!");
        await migrate();
    });

    beforeEach(async () => {
        vi.stubGlobal("fetch", receiver);
        receiver.mockClear();
        await cleanUp();
        await ensureTenant(tenantId);
        await runInTransaction(tenantDb, db =>
            db.query("DROP TABLE IF EXISTS pub_lists, pub_other, event, projection_progress;")
        );
        await runInTransaction("sequential", async db => {
            await createDataTables(db, otherSchema);

            for (const name of ["pub_lists", "pub_other"]) {
                await db.query(
                    "INSERT INTO projection_deployment_done (data_table_name, tenant_id) VALUES ($1, $2);",
                    [name, tenantId]
                );
            }
        });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    afterAll(async () => {
        await cleanUp();
        vi.unstubAllEnvs();
    });

    it("stores the event and applies it", async () => {
        await publish("a");
        await publish("b");

        expect(await read("pub_lists")).toEqual(["a", "b"]);
        expect(await eventCount()).toBe(2);
    });

    it("rejects events which do not match the schema", async () => {
        await expect(
            publishEvent(schema, tenantId, root, {
                name: "PubAdded",
                payloadFields: { listId: "l1", title: 1 as unknown as string },
            })
        ).rejects.toThrow("does not match the schema");
    });

    it("handles more parallel publishes than the pool has connections without losing updates", async () => {
        await deployOther(true);
        const titles = Array.from({ length: 20 }, (_, i) => `p${i}`);

        await Promise.all(titles.map(title => publish(title)));

        expect((await read("pub_lists"))?.sort()).toEqual([...titles].sort());
        expect((await read("pub_other"))?.sort()).toEqual([...titles].sort());
    });

    it("rolls the publish back if the promoted deployment fails", async () => {
        await deployOther(true);
        receiver.mockResolvedValueOnce(new Response(null, { status: 500 }));

        await expect(publish("a")).rejects.toThrow("returned status 500");

        expect(await read("pub_lists")).toBeNull();
        expect(await eventCount()).toBe(0);
    });

    it("marks another deployment as failed, which cannot be promoted any more", async () => {
        await deployOther(false);
        receiver.mockRejectedValueOnce(new Error("unreachable"));

        await publish("a");
        await publish("b");

        expect(await read("pub_lists")).toEqual(["a", "b"]);
        // it is not called again
        expect(receiver).toHaveBeenCalledTimes(1);
        await expect(promote(otherId)).rejects.toThrow("has missed an event");
    });

    it("leaves tables which are not done to the deployment workflow", async () => {
        await deployOther(true);
        await runInTransaction("sequential", db =>
            db.query("DELETE FROM projection_deployment_done WHERE tenant_id = $1;", [tenantId])
        );

        await publish("a");

        expect(await eventCount()).toBe(1);
        expect(await read("pub_lists")).toBeNull();
        expect(await read("pub_other")).toBeNull();
        expect(receiver).not.toHaveBeenCalled();
    });

    it("applies an event only once if the webhook is received twice", async () => {
        await deployOther(true);
        await publish("a");
        const [url, init] = receiver.mock.calls[0]!;

        await handleEventWebhook(otherSchema, new Request(url, init));

        expect(await read("pub_other")).toEqual(["a"]);
    });

    it("fails instead of waiting forever if a row of the receiver is locked", async () => {
        await deployOther(true);
        await publish("a");

        await runInTransaction(tenantDb, async db => {
            await db.query("SELECT * FROM pub_other FOR UPDATE;");
            await expect(publish("b")).rejects.toThrow("returned status 500");
        });

        expect(await read("pub_lists")).toEqual(["a"]);
    }, 20_000);

    it("refuses new deployments until a failed one is rolled back", async () => {
        await deployOther(false);
        receiver.mockRejectedValueOnce(new Error("unreachable"));
        await publish("a");
        const deployNext = () => runInTransaction("sequential", db => validateSchema(db, schema));

        await expect(deployNext()).rejects.toThrow("please rollback it first");

        await rollback(otherId);
        await expect(deployNext()).resolves.toBeUndefined();
    });

    it("passes the protection of a Vercel deployment, without following redirects with it", async () => {
        vi.stubEnv("VERCEL_AUTOMATION_BYPASS_SECRET", "bypass-secret");
        await deployOther(true);
        await publish("a");

        const init = receiver.mock.calls[0]![1];
        expect(new Headers(init.headers).get("x-vercel-protection-bypass")).toBe("bypass-secret");
        expect(init.redirect).toBe("error");
    });

    it("sends no bypass header where Vercel set no secret", async () => {
        vi.stubEnv("VERCEL_AUTOMATION_BYPASS_SECRET", "");
        await deployOther(true);
        await publish("a");

        const init = receiver.mock.calls[0]![1];
        expect(new Headers(init.headers).has("x-vercel-protection-bypass")).toBe(false);
    });

    it("rejects webhooks without the secret", async () => {
        const response = await handleEventWebhook(
            otherSchema,
            new Request("http://localhost", { method: "POST", body: "{}" })
        );

        expect(response.status).toBe(401);
    });

    it("sends nothing for failing commands", async () => {
        await deployOther(true);
        await command(schema, tenantId, root, scope => scope.publishEvent(added("only", "once")));
        expect(await read("pub_lists", "once")).toEqual(["only"]);

        await expect(
            command(schema, tenantId, root, async scope => {
                await scope.publishEvent(added("never", "once"));
                throw new Error("abort");
            })
        ).rejects.toThrow("abort");
        expect(await read("pub_lists", "once")).toEqual(["only"]);
        expect(await read("pub_other", "once")).toEqual(["only"]);
    });

    describe("locks in commands", () => {
        it.each<[string, (scope: Scope) => Promise<unknown>]>([
            ["getAll", scope => scope.getAll("pub_lists")],
            ["getPaginated", scope => scope.getPaginated("pub_lists")],
        ])(
            "are not taken by %s",
            async (_, read_) => {
                await publish("a");

                await command(schema, tenantId, root, async scope => {
                    await read_(scope);
                    // would wait for the end of the command if the row was locked
                    await publish("b");
                });

                expect(await read("pub_lists")).toEqual(["a", "b"]);
            },
            10_000
        );

        it("are taken by publishing, until the command ends", async () => {
            await publish("a");
            let done = false;

            const { other } = await command(schema, tenantId, root, async scope => {
                await scope.publishEvent(added("b"));
                const other = publish("c").then(() => void (done = true));
                await new Promise(resolve => setTimeout(resolve, 300));

                expect(done).toBe(false);
                return { other };
            });

            await other;
            expect(await read("pub_lists")).toEqual(["a", "b", "c"]);
        });

        it("guard a check which is done after publishing", async () => {
            const addOnce = () =>
                command(schema, tenantId, root, async scope => {
                    await scope.publishEvent(added("only"));
                    // the others wait in publishEvent meanwhile
                    await new Promise(resolve => setTimeout(resolve, 100));

                    if ((await scope.getById("pub_lists", "l1")).titles.length > 1) {
                        throw new Error("exists already");
                    }
                });

            const results = await Promise.allSettled([addOnce(), addOnce(), addOnce()]);

            expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
            expect(await read("pub_lists")).toEqual(["only"]);
            expect(await eventCount()).toBe(1);
        });

        it("are only taken for the rows of the event", async () => {
            await command(schema, tenantId, root, async scope => {
                await scope.publishEvent(added("a", "l1"));
                await publish("a", "l2");
            });

            expect(await read("pub_lists", "l2")).toEqual(["a"]);
        }, 10_000);

        it("are taken by getById, until the command ends", async () => {
            await publish("a");
            let done = false;

            const { other } = await command(schema, tenantId, root, async scope => {
                await scope.getById("pub_lists", "l1");
                const other = publish("b").then(() => void (done = true));
                await new Promise(resolve => setTimeout(resolve, 300));

                expect(done).toBe(false);
                return { other };
            });

            await other;
            expect(await read("pub_lists")).toEqual(["a", "b"]);
        });

        it("are taken by getById before it reads, also for a row which does not exist", async () => {
            const addOnce = () =>
                command(schema, tenantId, root, async scope => {
                    if (!(await scope.getById("pub_lists", "l1"))) {
                        await new Promise(resolve => setTimeout(resolve, 100));
                        await scope.publishEvent(added("only"));
                    }
                });

            await Promise.all([addOnce(), addOnce(), addOnce()]);

            expect(await read("pub_lists")).toEqual(["only"]);
            expect(await eventCount()).toBe(1);
        });

        it("can be taken by name to guard a list", async () => {
            const addFirst = (listId: string) =>
                command(schema, tenantId, root, async scope => {
                    await scope.lock("first-list");

                    if (!(await scope.getAll("pub_lists")).length) {
                        await new Promise(resolve => setTimeout(resolve, 100));
                        await scope.publishEvent(added("first", listId));
                    }
                });

            await Promise.all(["l1", "l2", "l3"].map(addFirst));

            expect(await eventCount()).toBe(1);
        });

        it("by name don't block other names, and can be taken twice", async () => {
            await command(schema, tenantId, root, async scope => {
                await scope.lock("a");
                await scope.lock("a");
                await command(schema, tenantId, root, other => other.lock("b"));
            });
        }, 10_000);

        it.each(["succeeds", "fails"])(
            "are released if the command %s",
            async outcome => {
                const run = command(schema, tenantId, root, async scope => {
                    await scope.lock("a");
                    await scope.getById("pub_lists", "l1");

                    if (outcome === "fails") {
                        throw new Error("abort");
                    }
                });
                await (outcome === "fails" ? expect(run).rejects.toThrow("abort") : run);

                await command(schema, tenantId, root, async scope => {
                    await scope.lock("a");
                    await scope.getById("pub_lists", "l1");
                });
            },
            10_000
        );
    });

    describe("list reads in commands", () => {
        it("continue with a cursor after deleting the rows of a page", async () => {
            for (const listId of ["l1", "l2", "l3", "l4"]) {
                await publish("a", listId);
            }

            const second = await command(schema, tenantId, root, async scope => {
                const first = await scope.getPaginated("pub_lists", {
                    pagination: { perPage: 2 },
                });

                for (const { id } of first.data) {
                    await scope.publishEvent({ name: "PubRemoved", payloadFields: { listId: id } });
                }

                return await scope.getPaginated("pub_lists", {
                    pagination: { perPage: 2, after: first.pagination.nextCursor },
                });
            });

            expect(second.data.map((entry: { id: string }) => entry.id)).toEqual(["l3", "l4"]);
            expect(second.pagination).toMatchObject({ page: 1, total: 2 });
        });

        it("see what the command has published", async () => {
            const result = await command(schema, tenantId, root, async scope => {
                expect(await scope.getAll("pub_lists")).toEqual([]);
                await scope.publishEvent(added("a"));
                return await scope.getAll("pub_lists");
            });

            expect(result).toEqual([{ id: "l1", titles: ["a"] }]);
        });
    });
});
