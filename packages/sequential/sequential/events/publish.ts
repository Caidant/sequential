import type { EventPayloadOf } from "@/schema/types/event";
import type { Caller } from "@/schema/types/permission";
import {
    applyProjections,
    entityLockName,
    getAffectedEntities,
    getEventForCurrentConfig,
    type AppliedProjectionChange,
    type EventData,
} from "@/sequential/applyProjections";
import { projectionDataAll, projectionDataById, projectionDataPage } from "@/sequential/data";
import { lock, lockEventLogShared, runInTransaction } from "@/sequential/db/postgres";
import { getDeploymentId } from "@/sequential/deploy/id";
import { assertCanPublish } from "@/sequential/permissions";
import { executeQueryAll, executeQueryPage } from "@/sequential/query";
import type { DeploymentSchema, Event, StoredDeploymentSchema } from "@/sequential/types";
import { getDoneDataTableNames } from "./done";
import { notifyProjectionChanges } from "./notify";
import { ensureTenant } from "./tenant";
import { sendWebhooks, type Deployment } from "./webhook";

type TransactionContext = Parameters<Parameters<typeof runInTransaction>[1]>[1];
type Client = Parameters<Parameters<typeof runInTransaction>[1]>[0];

/** a stored event whose webhooks are still to be sent */
interface PublishedEvent {
    event: EventData;
    deployments: Deployment[];
}

export async function publishEvent(
    schema: DeploymentSchema,
    tenantId: string,
    caller: Caller,
    event: EventPayloadOf<Event>
) {
    await command(schema, tenantId, caller, scope => scope.publishEvent(event));
}

/** reads and publishes in one transaction, all locks are held until it ends */
export async function command<Result>(
    schema: DeploymentSchema,
    tenantId: string,
    caller: Caller,
    logic: (scope: {
        publishEvent: (event: EventPayloadOf<Event>) => Promise<void>;
        lock: (name: string) => Promise<void>;
        getById: (projectionName: string, id: string, params?: any) => Promise<any>;
        getPaginated: (projectionName: string, params?: any) => Promise<any>;
        getAll: (projectionName: string, params?: any) => Promise<any>;
        queryAll: (
            queryName: string,
            options?: { params?: object }
        ) => Promise<Record<string, unknown>[]>;
        queryPaginated: (
            queryName: string,
            options?: { params?: object; pagination?: object }
        ) => Promise<unknown>;
    }) => Promise<Result>
) {
    return await inTenantTransaction(tenantId, async (db, context) => {
        const published: PublishedEvent[] = [];
        const result = await logic({
            publishEvent: async event => {
                published.push(
                    await publishInTransaction(db, context, schema, tenantId, caller, event)
                );
            },
            lock: async name => {
                // the prefix keeps the names apart from the ones of rows and of internal locks
                await lock(db, `command:${name}`);
            },
            getById: async (projectionName, id, params) => {
                const projection = schema.projections.find(p => p.name === projectionName);

                // before reading. Included rows are not locked, their ids are only known after it
                if (projection) {
                    await lock(db, entityLockName(projection, id));
                }

                return await projectionDataById(schema, db, caller, projectionName, id, params);
            },
            getPaginated: (projectionName, params) =>
                projectionDataPage(schema, db, caller, projectionName, params),
            getAll: (projectionName, params) =>
                projectionDataAll(schema, db, caller, projectionName, params),
            queryAll: (queryName, options) =>
                executeQueryAll(schema, db, caller, queryName, options?.params),
            queryPaginated: (queryName, options) =>
                executeQueryPage(
                    schema,
                    db,
                    caller,
                    queryName,
                    options?.params,
                    options?.pagination
                ),
        });

        // only once the logic has succeeded, other deployments cannot roll an event back
        const publisherDataTableNames = schema.projections.map(p => p.dataTableName);

        for (const { event, deployments } of published) {
            await sendWebhooks(deployments, tenantId, event, publisherDataTableNames);
        }

        return result;
    });
}

async function inTenantTransaction<Result>(
    tenantId: string,
    callback: (db: Client, context: TransactionContext) => Promise<Result>
) {
    await ensureTenant(tenantId);

    return await runInTransaction(`s_${tenantId}`, async (db, context) => {
        // always taken before any entity lock
        await lockEventLogShared(db);
        return await callback(db, context);
    });
}

async function publishInTransaction(
    db: Client,
    context: TransactionContext,
    schema: DeploymentSchema,
    tenantId: string,
    caller: Caller,
    event: EventPayloadOf<Event>
): Promise<PublishedEvent> {
    const validEvent = getEventForCurrentConfig(schema, event);

    if (!validEvent) {
        throw new Error(`event '${event.name}' does not match the schema`);
    }

    // nothing is written before this, the logic of a command might catch the error and go on
    assertCanPublish(
        caller,
        schema.events.find(e => e.name === validEvent.name)!
    );

    // lock the rows of all deployments before the serial is assigned, this way the events of a row
    // are applied in order, here and by the webhooks
    const deployments = await getDeployments();
    const lockNames = getAffectedEntities(
        [...schema.projections, ...deployments.flatMap(d => d.schema.projections)],
        validEvent
    ).map(({ projection, id }) => entityLockName(projection, id));

    for (const lockName of lockNames) {
        await lock(db, lockName);
    }

    const inserted = await db.query(
        /* sql */ `INSERT INTO event (name, payload) VALUES ($1, $2) RETURNING serial;`,
        [validEvent.name, JSON.stringify(validEvent.payloadFields)]
    );
    const storedEvent = { ...validEvent, serial: Number(inserted.rows[0]!.serial) };
    const done = await getDoneDataTableNames(tenantId);
    const changes: AppliedProjectionChange[] = [];

    await applyProjections(
        db,
        schema,
        storedEvent,
        schema.projections.map(p => p.dataTableName).filter(name => !done.has(name)),
        change => changes.push(change)
    );

    context.runAfterCommit(() => notifyProjectionChanges(tenantId, changes));

    return { event: storedEvent, deployments };
}

async function getDeployments(): Promise<Deployment[]> {
    const ownDeploymentId = getDeploymentId();

    // a command might hold row locks already
    return await runInTransaction(
        "sequential",
        async db => {
            const result = await db.query(
                /* sql */ `SELECT id, schema, promoted, webhook_url, failed FROM deployment WHERE NOT superseded;`
            );

            return result.rows.map(row => ({
                id: row.id as string,
                schema: row.schema as StoredDeploymentSchema,
                promoted: row.promoted as boolean,
                // the own deployment has written its tables already
                webhookUrl: row.id === ownDeploymentId ? null : (row.webhook_url as string),
                failed: row.failed as boolean,
            }));
        },
        "lockHolder"
    );
}
