# Step 12 notes

Live server: `https://learn-mcp-step-12.soban2.workers.dev/mcp` (deployed 2026-12-19, version 941f4257).

## Prompt 1: copying step 11

Step 12 starts as a copy of step 11's committed code, following "Copying a step" in AGENTS.md, so it deploys beside step 11 as its own Worker and shares none of its resources.

### What was copied

All of step 11's tracked source and config: `src/`, `test/`, `widgets/`, `db/`, `migrations/`, `scripts/`, `skills/`, `evals/`, `policies/`, the config files, the lockfile and the design notes (`TENANCY.md`, `RETRIEVAL.md`, `WIDGETS.md`, `SKILLS.md`, `DURABLE-OBJECTS.md`). Not copied: step 11's `README.md`, `NOTES.md`, `TRY-IT.md`, the screenshots, `node_modules/`, `.cloudflare/`, `dist/` and the git-ignored env files (fresh ones were written).

No `cf migrate` was needed: step 11 already used the Cloudflare CLI with `cloudflare.config.ts`.

### What was renamed

`learn-mcp-step-11` became `learn-mcp-step-12` in `cloudflare.config.ts` (the Worker name, the `USER_STATE` binding's worker, `BETTER_AUTH_URL`), `package.json`, the lockfile, the MCP server name in `src/server.ts`, and the branch names in the scripts, tests and example env files. Comments that say a feature was added in step 11 were left as they are, because they record history.

`compatibilityDate` stays `2026-12-15`, not today (2026-12-18): the local runtime in the test plugin (workerd 1.20261201.1) accepts dates only up to 2026-12-15.

### Step 12's own resources

All Cloudflare resources are on the new account (`soban2.workers.dev`). The step 12 folder is bound to it with `npx cf auth activate bootcamp2 .`, so steps 1 to 10 still use the old account.

| Resource | Name | Notes |
| --- | --- | --- |
| D1 (auth only) | `learn-mcp-step-12-auth` | Auth migration applied locally and remotely |
| Workers KV | `learn-mcp-step-12-settings` | The per-company settings cache |
| Neon, shared database | branches `step-12` (from `step-11`) and `step-12-dev` (from `step-11-dev`) in project `learn-mcp-step-10` | New `stockroom_app` password on both |
| Neon, enterprise demo database | **new project** `learn-mcp-step-12-enterprise`, branches `step-12` and `step-12-dev` | See below |
| Hyperdrive | `learn-mcp-step-12-neon` and `learn-mcp-step-12-enterprise-demo` | Query caching off, logging in as `stockroom_app` |
| Durable Object namespace | `learn-mcp-step-12_UserState` | Made by the first deploy |

Why a new enterprise project: the old one (`learn-mcp-step-07-enterprise`) was at the free plan's 10 branches, and Neon won't delete a branch that has children. The only branches it could delete were `step-11` and `step-11-dev`, which step 11 still needs while it is graded. The new project's `step-12` branch was built from the 13 migrations, plus the demo company's settings row copied from step 11's enterprise branch. Then `step-12-dev` was branched from it.

Env files (git-ignored): `.env`, `.env.migrate`, `.env.migrate.production`, `.dev.vars` (a fresh `BETTER_AUTH_SECRET`) and `.env.embed`.

`.env.embed` uses the new account: its account ID and a Workers AI token soban made there (checked with one bge-m3 call: 1,024 numbers back).

### Checks

- `stockroom_app` signs in to all four step 12 databases.
- `npm run typecheck` and `npx cf build` passed.
- `npm run test:quick`: 275 of 275 passed in 27 files (about 5 minutes). The isolation suites (`npm run test:isolation`) run once, at the end of step 12.

## Prompt 2: the plan

`QUEUES.md` explains Queues in plain words and plans the bulk import: the tools, the queues, the message shape and the idempotent consumer.

## Prompt 3: the queues

Created on the new account with `npx cf queues create --queue-name <name>`:

| Queue | ID |
| --- | --- |
| `learn-mcp-step-12-order-imports` | `27c59e42e02844c4a058ea826aca2a8d` |
| `learn-mcp-step-12-order-imports-dlq` | `250176eadc884918905fe5dc4155df77` |

Both keep unread messages for 24 hours (86,400 seconds), the fixed retention on Workers Free.

`cloudflare.config.ts` binds the main queue twice. `ORDER_IMPORTS: bindings.queue(...)` is the producer, and `triggers.queue(...)` is the consumer, with batch size 5, a batch timeout of 5 s, 3 retries, a retry delay of 30 s, a concurrency cap of 5 and the dead-letter queue. The comments there explain each number. The DLQ's own consumer comes in prompt 5, together with the `queue()` handler. Until then the Worker isn't deployed.

## Prompt 4: bulk_import_orders (the producer)

- **Migration `0014_order_imports.sql`** adds `imports` (one row per import: who started it, totals, `queued` or `stopped`) and `import_items` (one row per order, with its outcome and reason). The primary key `(org_id, import_id, item)` is what the consumer will use to stay idempotent. Both tables have forced row-level security on `app.tenant_id`, like every business table. The connector role may only insert, may update `status` and `stop_reason` (not `org_id`), and may never delete or truncate. It is applied to both `step-12-dev` databases. Production gets it at deploy.
- **`src/imports/csv.ts`** is a small CSV reader: quotes, commas inside quotes, CRLF, a byte order mark, blank lines. **`src/imports/plan.ts`** checks the header and limits (100,000 characters, 2,000 lines, 500 orders, 50 lines per order) and groups lines into orders. A problem with the whole file refuses the import. A problem with one order fails only that order, with a reason. It also defines the message schema (`importBatchSchema`) and cuts the orders into messages of up to 50 orders and 100 KB, then into `sendBatch` calls under 256 KB.
- **`bulk_import_orders`** (`src/tools/bulk-import-orders.ts`) is admin-only and counts against the write limit. Its annotations are `readOnlyHint: false`, `destructiveHint: false` and `idempotentHint: false`. Steps: check the CSV; record the import and the orders that already failed, in one transaction; send the batches, each wrapped in the tenant envelope (`orgId`, `userId`, `requestId`, no role); return the import ID straight away. If the queue fails partway, the unsent orders are marked failed, so the import can still finish.
- **Tests:** `test/imports-csv.test.ts` (15) and `test/bulk-import-orders.test.ts` (5, with `sendBatch` watched or made to fail). The write-limit guard now expects 10 write tools. The data matrix and the cross-tenant suite cover the new tool and tables.
- Affected tests: 71 passed (the two new files, write-limit, query-org-filter, tenant-router, data-matrix), plus 12 of 12 in the cross-tenant "every tool" and "WHERE clause removed" parts.
- Until prompt 5 adds the `queue()` handler, the local runtime logs "Expected default export ... to define a `queue()` function" when a test queues real messages. That is expected, and no test fails because of it.

## Prompt 5: the consumers

`src/imports/consumer.ts`, reached from `queue()` in `src/index.ts`, which picks the consumer by `batch.queue`.

**For each message of the main queue:**
1. Parse it with `importBatchSchema`. If it doesn't match, log it (without its contents) and ack: retrying can't fix it.
2. Re-resolve the tenant from the envelope with `resolveWorkTenant`. This is the same `lookupTenant` that every `/mcp` request now uses, so membership and role are read from D1 now, and the tenant router picks the company's database. If the starter was removed, or is no longer an admin, the import is **stopped** with the reason. This message's orders, and every later message's, are marked failed with that reason. Then the message is acked.
3. Open one `forTenant` transaction on the company's database (row-level security applies) and check that the import belongs to this company and this user. A forged or mismatched envelope is logged and dropped.
4. For each order: **claim** `(org_id, import_id, item)` with `INSERT ... ON CONFLICT DO NOTHING`. Only the first delivery gets the row and saves the order, with `saveOrderIn`, the same code as `create_order` on this transaction. A business problem (unknown customer or product, a used order number, a future date) marks that order failed with the reason. The claim and the order commit together, so a retried or duplicated message can never save an order twice.

**Retry or not:**
- Anything thrown is retried with a growing delay (30, 60, 120 s): Neon or Hyperdrive down, a timeout, a deadlock, D1 failing, an unbound database. Each message is acked or retried on its own.
- Order problems, a lost right and bad or forged messages are acked. The same input would fail the same way every time.

**Dead-letter consumer:** a second `triggers.queue` on `learn-mcp-step-12-order-imports-dlq` (batch 10, 30 s, 3 retries, concurrency 1). It runs as the system (`serviceContext`: the company's database, no person's authority) and marks the message's unsettled orders failed: "still failed after 4 tries". Orders an earlier try saved stay `done`. So an import always finishes.

**Other changes:** `saveOrder` is split into `saveOrder(ctx)` and `saveOrderIn(db, orgId)`. `resolveTenant` now calls `lookupTenant`, with the same responses as before.

**Tests:** `test/import-consumer.test.ts` (12): valid and failed orders, the same message twice, two deliveries at once, a used number, a database outage (retried with a 60 s delay, nothing saved, then saved once), a bad message, a forged envelope, demotion and removal mid-import, and the DLQ. `query-org-filter` covers the new SELECT. Affected files: 112 of 112 passed in 9 files, and the "no queue() handler" log is gone.

## Prompt 6: get_import_status

`src/tools/get-import-status.ts`, which reads through `forTenant` (read only).

- **Input:** `import_id` (optional, a UUID). Without it, the tool uses the caller's most recent import.
- **Only the caller's own imports:** the query filters on the company *and* `started_by` = the signed-in user, and row-level security keeps other companies out too. A colleague's import ID, or another company's, gets the same "No import ... was started by you" answer as a made-up one, so nobody learns which IDs exist.
- **Answer:**
  - `state`: waiting, running, finished or stopped.
  - `finished`: true when every order is done or failed.
  - Counts: total, done, failed and pending.
  - `stop_reason`.
  - The first 10 failed orders, each with its order number, CSV lines and reason.
  - When more than 10 failed: `more_failures`, plus up to 5 `failure_reasons`, grouped by the reason's first sentence and counted. A 500-order import with every order failed still gives a few kilobytes.
- **Annotations:** read only, idempotent and not destructive. It is not admin only: a member can read their own old imports, though only admins can start one.
- **Tests:** `test/get-import-status.test.ts` has 7 tests: no import yet, waiting then finished, latest by default, 30 failures grouped, stopped, another person's import in the same company and in another company, and a bad ID. The isolation suites check the new tool too. `data-matrix` and `cross-tenant` call it with the other company's import ID, which the tenancy seed now creates with a failed order naming the secret customer. `query-org-filter` covers its 3 SELECTs. Affected files: 71 of 71 passed in 8 files, including the full cross-tenant suite.

## Prompt 7: deploy and try it

- **Migration:** 0014 was applied to production (the shared and enterprise step-12 databases) with `npm run neon:migrate:all:production`.
- **Deploy:** the first deploy used `--secrets-file`. A fresh production `BETTER_AUTH_SECRET` was written to a temporary file, which was deleted right after. The deploy lists a producer for `learn-mcp-step-12-order-imports`, and consumers for it and for `-dlq`.
- **Live checks:** `/api/auth/jwks` was warmed (200). `/mcp` without a token answers 401 with its resource metadata.
- **Queue backlog right after the deploy** (`npx cf queues metrics get <id>`): 0 messages in the main queue and 0 in the DLQ.
- **Sample:** `samples/orders-with-bad-rows.csv` has 15 orders: 8 good, 4 caught by the tool's CSV checks and 3 caught by the consumer. Expected: 8 saved, 7 failed, finished. The prompts are in `TRY-IT.md`.
- **Production users:** Alice (`alice12@gmail.com`, shared tier) and Bob (`bob12@gmail.com`, dedicated tier, `HYPERDRIVE_ENTERPRISE_DEMO`). Both are verified, seeded with 234 orders (including order 1234), and have their policies and product descriptions embedded with bge-m3.

## Trying it in Claude and ChatGPT

Users: Alice (`alice12@gmail.com`, shared tier) in Claude, and Bob (`bob12@gmail.com`, dedicated tier) in ChatGPT. The sample is `samples/orders-with-bad-rows.csv`, and the prompts are in `TRY-IT.md`.

- **ChatGPT (Bob):** sent the whole CSV. The import finished with **15 orders, 20 lines, 8 saved, 7 failed, 0 pending**, exactly as expected (`chatgpt.png`, `chatgpt2.png`).
- **Claude (Alice):** Claude checked the CSV itself and sent only the 9 orders it judged clean, holding back the other 6 to ask me about them (`claude.png`).
  - The import finished with 7 of 9 saved and 2 failed with the right reasons: no customer "Hyderabad Bazaar" and no product "Golden Ghee 1kg" (`claude2.png`).
  - `list_orders` then showed IMP-1001 and IMP-1004 with today's list prices (`claude3.png`).
  - Two lessons came out of this. Claude was wrong to hold back IMP-1003, because an empty date is allowed and means today. And the line numbers in the reasons came from Claude's shortened CSV, not my file.
  - The I1 prompt in `TRY-IT.md` now says to send the CSV exactly as it is. The tool description now says it too (redeployed as version 941f4257).
- **Queue backlog** (`npx cf queues metrics get`): 0 in the main queue and 0 in the dead-letter queue right after the deploy. The main queue empties within seconds of an import, and the dead-letter queue stays at 0 because no message failed 4 times.

## Submission checklist evidence

- **Tenant isolation:**
  - Every message carries `tenant` (`orgId`, `userId`, `requestId`), and `importBatchSchema` refuses a message without it.
  - The consumer re-resolves the tenant from D1 and writes only through `forTenant`, so the tenant router and row-level security apply.
  - It checks that the import belongs to that company and that user. A forged envelope naming another company writes nothing in either company (`test/import-consumer.test.ts`).
  - `get_import_status` shows only the caller's own imports.
  - The data matrix and the cross-tenant suite call both new tools and read the other company's import by its ID.
- **Authority at run time:** `test/import-consumer.test.ts` covers both cases.
  - Removal: it deletes the starter's membership mid-import, then delivers both batches of a 60-order import. Nothing is saved, the import is `stopped` ("no longer a member"), and all 60 orders are failed with that reason.
  - Demotion: it demotes the starter to member, with the same result ("no longer an admin").
- **Full test run:** `npm test` passed 348 of 348 tests in 33 files (2026-12-19), including the full cross-tenant suite.

## Looking ahead: file uploads

Today the CSV travels as text inside the tool call. So it passes through the model's context, which is why the limits are 100,000 characters and 500 orders, and why the model can "help" by rewriting it, as Claude did here. Once clients support MCP's File Uploads extension (an experimental draft), `bulk_import_orders` would change like this:

1. **Ask for an upload target.** A new `start_order_import` tool (or the upload step of the extension) returns a short-lived pre-signed URL for Cloudflare R2. The object key is `org:<orgId>:user:<userId>:imports:<importId>.csv`, built with the tenant helpers from the verified token, never from input.
2. **The client uploads the file directly** over HTTPS. The bytes never enter the model's context, so the model can't edit the file, and the size limit can grow, for example to a few MB.
3. **Then the server takes over.** An R2 event notification (or a call to `bulk_import_orders` with only the `import_id`) queues a job. The job reads the object in chunks, runs the same `planImport` checks, and sends the same 50-order batches with the same tenant envelope. The consumer, the idempotency key and the dead-letter queue stay as they are.
4. **Clean up.** The object gets a lifecycle rule (delete after 7 days), and `get_import_status` doesn't change.

Until then, I keep the text path and its size limit with a clear error.

## Reflection

- **What I learned:** A queue delivers each message at least once, so the consumer has to be safe to run twice. Claiming each order by import ID and row number, in the same transaction that saves it, means a retried or duplicated message can never create a second order. And background work must re-check the person's rights when it runs, not trust the role from when it was queued.
- **What was hard, and how I got past it:** Deciding which errors should retry and which shouldn't. I sorted them by asking "would the same message fail the same way again?". A bad order, a lost right or a forged message gets acked with a reason. A database or network problem gets retried with a growing delay, and the dead-letter consumer makes sure an import still finishes. Testing it in Claude was hard in a different way: the model "cleaned" my CSV before sending it, so I learned to tell it to pass the data exactly as it is.
- **What I will learn next on my own:** Cloudflare Workflows for jobs with ordered steps and waits (step 13), and how MCP File Uploads with pre-signed R2 URLs would let large CSVs skip the model's context.
