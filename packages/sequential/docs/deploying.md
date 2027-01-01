---
title: Deploying
description: Deploy, promote and roll back a schema, and how to change one.
highlight:
  title: "Safe schema changes"
  text: "A new schema version fills its tables next to the running one, is promoted when it is ready and can be rolled back."
---

Deploying starts a workflow which fills the tables of the new schema. Promoting fails (409 with the
reason) until it is done. Call the routes of the **new** deployment by its public url, e.g. in the
pipeline. The `event` route next to `deploy` becomes the webhook of the other deployments:

```bash
auth="Authorization: Bearer $DEPLOY_SECRET"
id=$(curl -fsS -X POST -H "$auth" "$URL/.well-known/sequential/deploy" | jq -r .deploymentId)

until curl -fsS -X POST -H "$auth" -d "{\"deploymentId\":\"$id\"}" "$URL/.well-known/sequential/promote"; do sleep 5; done
```

The id of a deployment is `deployments.id`. Deploying, publishing and `status()` throw without it. On
Vercel pass `VERCEL_DEPLOYMENT_ID`, which is set if system environment variables are exposed to the
project. Elsewhere pass an id of your own. Locally also set `WORKFLOW_TARGET_WORLD=local`, as the
Workflow SDK otherwise assumes it runs on Vercel.

`rollback` takes the same body and removes a deployment which is not wanted. From your own code:
`sq.schema.deploy(eventWebhookUrl, applyEvents)`, `sq.schema.promote(deploymentId)` and
`sq.schema.rollback(deploymentId)`.

## Vercel Deployment Protection

Protected deployments need [Protection Bypass for Automation](https://vercel.com/docs/deployment-protection/methods-to-bypass-deployment-protection/protection-bypass-automation)
to be enabled in the project. The event webhook then sends the secret by itself, from
`VERCEL_AUTOMATION_BYPASS_SECRET`, and fails on a redirect instead of following it. Your own calls of the routes, as
above, need the header:

```bash
curl -fsS -X POST -H "$auth" -H "x-vercel-protection-bypass: $VERCEL_AUTOMATION_BYPASS_SECRET" "$URL/.well-known/sequential/deploy"
```

All deployments need the current secret: after regenerating it, redeploy them.

## Changing the schema

What a change needs, before it is deployed like any other:

| Change                                                              | Needs                                                  |
| ------------------------------------------------------------------- | ------------------------------------------------------ |
| New event or projection                                             | nothing                                                |
| Fields of an event                                                  | a [compatible change](./events.md#changing-an-event)   |
| `fields`, `logic`, `upsert`, `delete`, `index`, `gdpr` of a projection | a [new `dataTableName`](./projections.md#changing-a-projection) |
| Permissions, queries                                                | nothing                                                |

## Changing `secrets.webhook`

All running deployments need the same value: a deployment with another one misses events and is marked as
failed. So don't change it together with the schema:

1. Set the new value, and deploy and promote the app with an unchanged schema. The tables stay the same, so
   nothing is sent between the old and the new deployment
2. Then deploy the changed schema

## Auto rollback

Deployments which are never promoted keep their tables and receive events until they are rolled back.
The `cleanup` route rolls them back once they are too old:

1. Set the max age in hours, counted from the deploy: `deployments.maxAgeHours`. Without it,
   nothing is rolled back.
2. Add the `cleanup` [cron job](./operations.md#cron-jobs).

- a deployment is rolled back on the first run after it is too old, so with the hourly schedule up to
  an hour later. Vercel's Hobby plan only allows daily crons, there it can be up to a day
- every deployment which is neither promoted nor superseded counts, **also one which is `"ready"`** and
  waits for its promotion. Choose an age which is longer than that can take
- the response is `{ rolledBack, failed }`. If a deployment cannot be rolled back, the others still are,
  it is listed in `failed` with its `error` and the status is 500
- from your own code: `sq.schema.cleanup()`

## Status

`sq.schema.status()` tells how far the deployment of the running code (by its id) is, as
`{ status, deploymentId }`:

| `status`       | Meaning                                                               |
| -------------- | --------------------------------------------------------------------- |
| `"notStarted"` | there is no deployment with this id, `deploymentId` is `null`         |
| `"running"`    | deployed, tables are still being filled (also if its workflow died)   |
| `"ready"`      | all tables are filled, it can be promoted                             |
| `"promoted"`   | it is the promoted deployment                                         |
| `"superseded"` | it was promoted, and then replaced by a newer promoted deployment     |
| `"failed"`     | it has missed an event: roll it back and deploy again                 |
| `"outdated"`   | another deployment was promoted meanwhile: roll it back, deploy again |

- a new deployment of the app is `"notStarted"`, even if its schema has not changed
- a superseded deployment is final: deploying, promoting or rolling back its id fails
- a rolled back deployment is `"notStarted"` again
