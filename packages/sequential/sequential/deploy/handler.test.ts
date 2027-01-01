import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { migrate } from "@/sequential/db/migration";
import { runInTransaction } from "@/sequential/db/postgres";
import { sq } from "@/test/app/sequential";
import { applyEvents } from "@/test/app/workflows/applyEvents";

const secret = "deploy-secret-which-is-long-enough";
const url = (action: string) => `https://app.example.com/.well-known/sequential/${action}`;

const post = (action: string, body?: unknown, token: string | null = secret) =>
    new Request(url(action), {
        method: "POST",
        headers: token ? { authorization: `Bearer ${token}` } : {},
        body: body === undefined ? undefined : JSON.stringify(body),
    });

const deploy = (request: Request) => sq.schema.handleDeploy(request, applyEvents);

async function cleanUp() {
    await runInTransaction("sequential", db =>
        db.query("DELETE FROM deployment WHERE webhook_url = $1;", [url("event")])
    );
}

describe("deployment routes", () => {
    beforeAll(async () => {
        await migrate();
    });

    beforeEach(() => {
        vi.stubEnv("SEQUENTIAL_DEPLOY_SECRET", secret);
    });

    afterAll(async () => {
        vi.unstubAllEnvs();
        await cleanUp();
    });

    it("only accepts POST requests with the secret", async () => {
        const handlers = [
            deploy,
            (request: Request) => sq.schema.handlePromote(request),
            (request: Request) => sq.schema.handleRollback(request),
        ];

        for (const handle of handlers) {
            for (const token of [null, "wrong", `${secret}x`, ""]) {
                const response = await handle(post("x", { deploymentId: "d" }, token));
                expect(response.status).toBe(401);
            }

            const get = await handle(
                new Request(url("x"), { headers: { authorization: `Bearer ${secret}` } })
            );
            expect(get.status).toBe(405);
        }
    });

    it("fails without a configured secret, instead of being open", async () => {
        vi.stubEnv("SEQUENTIAL_DEPLOY_SECRET", "");

        await expect(deploy(post("deploy", undefined, ""))).rejects.toThrow(
            "the config `secrets.deploy` is required"
        );
    });

    it("needs the id of the deployment to promote and to roll back", async () => {
        for (const body of [undefined, {}, { deploymentId: 1 }, "x"]) {
            expect((await sq.schema.handlePromote(post("promote", body))).status).toBe(400);
            expect((await sq.schema.handleRollback(post("rollback", body))).status).toBe(400);
        }
    });

    it("reports why a deployment cannot be changed", async () => {
        for (const handle of [sq.schema.handlePromote, sq.schema.handleRollback]) {
            const response = await handle(post("x", { deploymentId: "does-not-exist" }));

            expect(response.status).toBe(409);
            expect(await response.json()).toEqual({
                error: expect.stringContaining("does-not-exist"),
            });
        }
    });

    it("deploys, promotes once the workflow is done, and rolls back", async () => {
        await cleanUp();

        const deployed = await deploy(post("deploy"));
        expect(deployed.status).toBe(200);
        const { deploymentId } = (await deployed.json()) as { deploymentId: string };
        expect(deploymentId).toBeTruthy();

        // the other deployments call the webhook which is next to the route
        const stored = await runInTransaction("sequential", db =>
            db.query("SELECT webhook_url FROM deployment WHERE id = $1;", [deploymentId])
        );
        expect(stored.rows[0].webhook_url).toBe(url("event"));

        await vi.waitFor(
            async () => {
                const promoted = await sq.schema.handlePromote(post("promote", { deploymentId }));
                expect(promoted.status).toBe(200);
                expect(await promoted.json()).toEqual({ deploymentId });
            },
            { timeout: 30_000 }
        );

        const rolledBack = await sq.schema.handleRollback(post("rollback", { deploymentId }));
        expect(rolledBack.status).toBe(200);

        const remaining = await runInTransaction("sequential", db =>
            db.query("SELECT id FROM deployment WHERE id = $1;", [deploymentId])
        );
        expect(remaining.rowCount).toBe(0);
    });
});
