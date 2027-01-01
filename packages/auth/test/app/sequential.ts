// stands in for an app which uses the package
import { defineEvent, defineProjection, newSequential } from "@caidant/sequential";
import { defineAuth } from "@/index";

export const auth = defineAuth({
    scopes: {
        "todos:read": { assignable: true },
        "todos:write": { assignable: true },
        "billing:manage": {},
    },
    roles: {
        member: { scopes: ["todos:read", "todos:write", "auth:users:read"] },
        support: { scopes: ["auth:users:read", "auth:users:update", "todos:read"] },
    },
    userFields: {
        department: "String|Null",
        seats: "Int",
        costCenter: { type: "String|Null", writableBy: "admin", index: true },
    },
});

const todoCreated = defineEvent({
    name: "TodoCreated",
    payloadFields: { todoId: "ID", title: "String", assigneeId: "ID" },
    permissions: { publish: ["todos:write"] },
});

const todos = defineProjection([todoCreated], {
    name: "todos",
    dataTableName: "todos",
    fields: { title: "String", assignee: { projection: "authUsers" } },
    index: ["title"],
    upsert: { TodoCreated: "todoId" },
    permissions: { read: ["todos:read"] },
    logic: event => ({
        title: event.payloadFields.title,
        assignee: event.payloadFields.assigneeId,
    }),
});

export const sq = newSequential([...auth.events, todoCreated], [...auth.projections, todos], [], {
    database: { url: process.env.DATABASE_URL },
    auth: { jwtSecret: process.env.JWT_SECRET },
    deployments: { id: process.env.VERCEL_DEPLOYMENT_ID },
});
