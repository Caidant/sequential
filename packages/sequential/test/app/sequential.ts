// stands in for a project which uses the framework
import { defineEvent, defineProjection, newSequential } from "@/index";

const itemAdded = defineEvent({
    name: "E2eItemAdded",
    payloadFields: {
        listId: "ID",
        title: "String",
    },
});

const lists = defineProjection([itemAdded], {
    name: "e2eLists",
    dataTableName: "e2e_lists",
    fields: {
        itemCount: "Int",
        titles: { elementType: "String" },
    },
    upsert: { E2eItemAdded: "listId" },
    logic: (event, current) => ({
        itemCount: (current?.itemCount ?? 0) + 1,
        titles: [...(current?.titles ?? []), event.payloadFields.title],
    }),
});

export const schema = { events: [itemAdded], projections: [lists] };

export const sq = newSequential(schema.events, schema.projections, [], {
    database: { url: process.env.DATABASE_URL },
    secrets: {
        // tests set them after this module is loaded
        get deploy() {
            return process.env.SEQUENTIAL_DEPLOY_SECRET;
        },
        get webhook() {
            return process.env.SEQUENTIAL_WEBHOOK_SECRET;
        },
        get cron() {
            return process.env.CRON_SECRET;
        },
    },
    deployments: {
        id: process.env.VERCEL_DEPLOYMENT_ID,
        get maxAgeHours() {
            const hours = process.env.SEQUENTIAL_DEPLOYMENT_MAX_AGE_HOURS;
            return hours ? Number(hours) : undefined;
        },
    },
});
