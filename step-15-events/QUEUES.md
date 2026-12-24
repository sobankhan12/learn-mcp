# Step 12 plan: bulk order import with Cloudflare Queues

Status: **plan only** (prompt 2). Nothing here is built yet. Prompts 3 to 7 build it.

Sources: the Cloudflare Queues docs, read on 2026-12-18. These pages: [overview](https://developers.cloudflare.com/queues/), [how Queues works](https://developers.cloudflare.com/queues/reference/how-queues-works/), [batching and retries](https://developers.cloudflare.com/queues/configuration/batching-retries/), [dead-letter queues](https://developers.cloudflare.com/queues/configuration/dead-letter-queues/), [delivery guarantees](https://developers.cloudflare.com/queues/reference/delivery-guarantees/), [JavaScript APIs](https://developers.cloudflare.com/queues/configuration/javascript-apis/), [limits](https://developers.cloudflare.com/queues/platform/limits/) and [pricing](https://developers.cloudflare.com/queues/platform/pricing/).

## Part 1: Queues in plain words

Think of a queue as a to-do tray between two people. One person drops notes in the tray and walks away. The other picks them up when they can, does the work, and throws each note away only once it's done.

**Producer.** The code that drops notes in the tray. Here that is the `bulk_import_orders` tool. It calls `env.ORDER_IMPORTS.sendBatch([...])` and returns at once, without waiting for any order to be saved. A send is finished when Cloudflare has written the message to disk, so once `send` returns, the message won't be lost. Each message can be up to 128 KB. One `sendBatch` call takes up to 100 messages, or 256 KB in total.

**Consumer.** The code that picks notes up. It is a `queue(batch, env, ctx)` function on the same Worker that serves `/mcp`. Cloudflare calls it when messages are waiting, so nobody polls the queue. Each queue has exactly one consumer. One Worker can consume several queues and tells them apart by `batch.queue`, which is how one Worker can handle both the import queue and its dead-letter queue.

**Batching.** The consumer gets messages a handful at a time, not one by one. Fewer calls means less overhead and fewer database round trips. Two settings decide when a batch is handed over, whichever comes first:
- `max_batch_size`: default 10, maximum 100 messages.
- `max_batch_timeout`: default 5 seconds, maximum 60.

So a batch can be smaller than the maximum when traffic is light.

**At-least-once delivery.** Cloudflare promises every message arrives *at least* once. Now and then the same message arrives twice: the consumer did the work, but the "done" signal got lost, so Cloudflare sends the message again. Order isn't guaranteed either. So the consumer must be **idempotent**: doing the same message twice must leave the database exactly as doing it once would. The docs say to dedupe on your own ID, not on Cloudflare's `message.id`.

**Retries.** When the handler returns normally, every message in the batch counts as done (acked). The consumer can also decide per message: `msg.ack()` means done, and `msg.retry({ delaySeconds })` means try again later. If the handler **throws**, the **whole batch** is retried, including messages that had already succeeded, unless they were acked one by one. That is why this plan acks or retries each message itself. `msg.attempts` says which try this is, starting at 1. `max_retries` (default 3, at most 100) caps the tries, so the default allows 4 deliveries in total. `retry_delay`, or a `delaySeconds` on each retry (up to 24 hours), spaces the tries out.

**Dead-letter queue (DLQ).** A message that runs out of retries is **deleted for good** unless the consumer names a dead-letter queue. With one, the message is moved there instead: a side tray of "couldn't do these", kept for inspection. A DLQ is an ordinary queue. With no consumer, its messages are kept for 4 days (on Workers Free, retention is 24 hours), then deleted. So this plan gives it a consumer that writes the failure down where the user can see it.

**Cost and limits that matter here.**
- Queues is on the Workers Free plan: 10,000 operations a day. A message costs about 3 operations (write, read, delete), and each retry adds one read. An import of 500 orders is 10 messages, about 30 operations.
- A consumer call gets 30 seconds of CPU time and 15 minutes of wall time.
- Up to 250 consumer calls can run at once, unless we set `max_concurrency` lower.

**Queue or Workflow?** Queues suit many independent pieces of work, like batches of orders that don't depend on each other. A Workflow (step 13) suits one job with ordered steps, waits and a status to check.

## Part 2: The plan

### What the user sees

1. "Import these orders" with CSV text. The model calls `bulk_import_orders`, which checks the CSV, records an import, queues it in batches and answers at once: "Import 7f3c… queued: 120 orders in 3 batches. Check on it with get_import_status."
2. A few seconds later the model calls `get_import_status`: "118 done, 2 failed: row 14 (customer 'Lahore Martt' not found), row 87 (order 1301 already exists). Finished."

### CSV format

One line per **order line**, the same shape as the sales sheet in migration 0001:

```
order_number,order_date,customer,product,quantity
1301,2026-12-18,Lahore Mart,Sugar 1kg,10
1301,2026-12-18,Lahore Mart,Black Tea 900g,2
1302,,orders@karachifoods.example,Cooking Oil 5L,4
```

- The header must match exactly (case and spaces ignored). Otherwise the tool refuses the whole import, with the expected header in the error.
- Quoted fields work, so `"Faisal Cash & Carry, Ltd"` is one field. The parser is small and lives in our code, with tests. No new dependency.
- Lines with the same `order_number` make one order. Their customer and date must agree, or the order fails with a reason.
- `order_date` may be empty, which means today in UTC, exactly as `create_order` does. A future date fails.
- No prices: each line is priced at the product's list price, exactly as `create_order` does.
- Limits, checked by the tool: CSV text up to **100 KB**, up to **2,000 lines**, up to **500 orders**, and up to **50 lines per order** (the same limit as `create_order`). The text passes through the model's context, so it has to stay small. NOTES.md will cover the File Uploads extension as the way past this later.

An **item** is one order in the import, numbered 1 to N in the order it first appears. Item numbers are the idempotency key (below). Each item also remembers its CSV line numbers, so a failure can say "lines 14 to 15".

### The tools

**`bulk_import_orders`** (producer)

- Input: `z.object({ csv: z.string().min(1).max(100_000) })`. No company or user IDs; they come from the token.
- Annotations: `readOnlyHint: false`, `destructiveHint: false` (it only adds), `idempotentHint: false` (a second call starts a second import), `openWorldHint: false`.
- Wrapped in `withWriteLimit`, so it counts as one write against the step 11 limit of 20 a minute. The guard test then expects 10 write tools.
- Steps:
  1. Parse the CSV, check the header and the limits, and group lines into items. Structural problems (bad header, too big, no rows) refuse the whole import with a clear error, and nothing is recorded.
  2. Run Zod checks on each item: an order number of the right form, a valid date, quantities that are positive whole numbers, and one customer per order. An item that fails is recorded as **failed straight away** with its reason. It isn't queued, so the user sees it in the first status check.
  3. In one `forTenant` transaction, insert the `imports` row (status `queued`, total items, total lines), plus the failed items from step 2.
  4. Split the valid items into **batches of 50 orders**, never splitting an order across messages. Send them with `sendBatch`, in chunks that stay under 100 messages and 256 KB per call.
  5. If sending fails partway, the items already sent will still run. Mark the unsent items failed ("could not be queued, try importing them again") and return an error that says how many were queued.
  6. Return `{ import_id, items, lines, batches, failed_now }` and a one-line summary telling the model to check with `get_import_status`.
- Who may call it: see **Decision 1** below.

**`get_import_status`** (read)

- Input: `z.object({ import_id: z.uuid().optional() })`. With no ID, it reports the caller's most recent import, which saves the model from remembering the ID.
- Annotations: `readOnlyHint: true`, `idempotentHint: true`.
- Reads only imports the caller started in their company (`org_id = $1 AND started_by = $2`, plus row-level security). Another user's or company's import ID gets the same "not found" as a made-up one.
- Returns `{ import_id, status, items, done, failed, pending, finished, created_at, failures: [...] }`. Up to 10 failures are listed with item, CSV lines, order number and reason. Past 10, it also returns `failure_reasons`: the count for each reason, for example `customer not found: 31`. This keeps the response small.
- `finished` is true when every item is done or failed, or the import was stopped.

### The queues

| | Name | Role |
| --- | --- | --- |
| Main queue | `learn-mcp-step-15-order-imports` | The tool sends here. This Worker consumes it. |
| Dead-letter queue | `learn-mcp-step-15-order-imports-dlq` | Messages that ran out of retries. This Worker consumes it too. |

The step number in the names keeps step 13, which copies this config, from taking step 12's messages. A queue has exactly one consumer.

In `cloudflare.config.ts` (prompt 3), the producer is `ORDER_IMPORTS: bindings.queue(...)`, and two consumer triggers point at this Worker:

| Setting | Main queue | DLQ | Why |
| --- | --- | --- | --- |
| `max_batch_size` | 5 | 10 | 5 messages × 50 orders = up to 250 orders per call, well inside 30 s of CPU and kind to Neon |
| `max_batch_timeout` | 5 s | 30 s | Imports start quickly. Dead letters aren't urgent. |
| `max_retries` | 3 | 3 | 4 tries in total, then the DLQ. The DLQ consumer only writes bookkeeping. |
| retry delay | per message: 30 s, 60 s, 120 s | 60 s | Spaces tries out, so a Neon or Hyperdrive blip can pass |
| `max_concurrency` | 5 | 1 | Caps parallel database connections from imports, so a big import can't crowd out the chat tools on the free Neon compute |
| `dead_letter_queue` | the DLQ | none | |

### The message

```ts
const importBatchSchema = z.strictObject({
  v: z.literal(1),                      // so a later change can be recognised
  tenant: tenantEnvelopeSchema,         // { orgId, userId, requestId }: step 7's envelope, no role in it
  importId: z.uuid(),
  batch: z.number().int().min(1),       // which batch of the import, for logs
  items: z.array(z.strictObject({
    item: z.number().int().min(1),      // the idempotency key, with importId
    lines: z.array(z.number().int().min(2)).min(1),   // CSV line numbers, for messages
    order_number: orderNumberInput,     // the same schemas as create_order
    order_date: z.iso.date().optional(),
    customer: customerInput,
    lines_in: z.array(lineInput).min(1).max(50),      // { product, quantity }
  })).min(1).max(50),
});
```

A batch of 50 orders with a few lines each is about 10 KB, far under the 128 KB limit. The consumer parses every message with this schema, because a message is input like any other.

### Database (Neon migration `0014_order_imports.sql`)

```sql
imports (
  import_id uuid PRIMARY KEY, org_id text NOT NULL, started_by text NOT NULL,
  status text NOT NULL CHECK (status IN ('queued','stopped')),
  stop_reason text, total_items int NOT NULL, total_lines int NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
)
import_items (
  org_id text NOT NULL, import_id uuid NOT NULL REFERENCES imports,
  item int NOT NULL, order_number text NOT NULL, csv_lines text NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('done','failed')),
  reason text, order_id bigint, finished_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, item)
)
```

- Both tables get the same row-level security as every business table: forced, `USING` and `WITH CHECK` on `current_setting('app.tenant_id', true)`, and grants to `stockroom_app` (SELECT and INSERT, plus UPDATE on `imports.status` and `stop_reason` only).
- `npm run neon:migrate:all` applies the migration to the shared database and the dedicated one.
- There are no counters to update. Done, failed and pending come from `count(*)` on `import_items`, so two consumers running at once can't race on a counter.

### How the consumer stays idempotent

The key is **(org_id, import_id, item)**, the primary key of `import_items`. Each message runs in **one `forTenant` transaction** on the company's own database, through the step 7 tenant router, so row-level security applies.

```
BEGIN; set_config('app.tenant_id', orgId, true)
for each item in the message:
  INSERT INTO import_items (... outcome 'done' ...) ON CONFLICT DO NOTHING RETURNING item
    → no row back: this item was already handled by an earlier delivery, skip it
  save the order (the same code as create_order, on this transaction)
    → saved:            set order_id on the item
    → business problem: set outcome 'failed' and the reason (unknown customer or product,
                        future date, order number already in use, ...)
COMMIT
```

Why this is safe:
- **The order and its item record commit together, or not at all.** A crash before COMMIT leaves nothing, so the retry starts clean. A crash after COMMIT leaves both, so the retry skips every item. No order can be saved without its item record.
- **Duplicate deliveries running at the same time** collide on the primary key. The second transaction waits for the first, and its `ON CONFLICT DO NOTHING` then returns no row, so it skips the item. One order, never two.
- **"Order number already exists" stays honest.** It means the number was used before this import, or twice inside the CSV, not by a retry of ours, because a retry never gets past the `import_items` check.
- `saveOrder` is split so its body can run on a transaction it is handed: `saveOrderIn(db, orgId, input)`, with `saveOrder(ctx, input)` wrapping it. `create_order` and `submit_draft` don't change.

### Tenant and authority checks, on every message

Before touching any data:

1. Parse the message with `importBatchSchema`. If it fails, log it (no row data) and **ack** it. Retrying a malformed message can't fix it.
2. **Re-resolve the tenant from the envelope**, using the same `resolveTenant` that `/mcp` uses, given `{ sub: userId, org: orgId }` instead of a token's claims. That re-reads **membership and role from D1 now**, not as they were when the import started, and picks the company's database. A new helper, `backgroundContext(tenant)`, wraps the result so `forTenant` and `saveOrder` work unchanged.
3. In the transaction, check that the import exists **for this company and was started by this user**, and isn't `stopped`. If it doesn't, log a security event and ack.
4. If the user has been **removed** or lost the right role (**demoted**, see Decision 1), set the import to `stopped` with the reason "<user> is no longer a member / no longer an admin of this company". Every item in the message is marked failed with that reason. Then ack. Later messages of the same import see `stopped` and do the same, so the import still finishes and its status explains why.

### Which errors retry and which don't

| What happened | Example | What the consumer does |
| --- | --- | --- |
| Temporary infrastructure problem | Neon or Hyperdrive connection error, timeout, serialization failure (40001), deadlock (40P01), the company's database briefly unreachable | Roll back, then `msg.retry({ delaySeconds: 30 × 2^(attempts-1) })`. After 4 tries it goes to the DLQ. |
| A problem with one order | Unknown customer or product, future date, order number in use, lines that disagree | Record that item as failed with the reason. Don't retry; the same data would fail again. |
| The person lost the right | Removed or demoted since the import started | Stop the import with a reason, fail the message's items, ack |
| Bad or foreign message | Fails the schema, unknown import, import of another company or user | Log it and ack. Never retry. |
| A bug in our code (anything else thrown) | | Retry like a temporary problem, so it ends in the DLQ and shows up as failed rows, not lost ones |

Each message is acked or retried by itself, so one bad message never makes the other messages in its batch run again.

### The dead-letter consumer

For each dead message, it parses the message and re-resolves the company's database (step 2 above), so it can write to the right database. Membership isn't needed: it saves no orders and only writes bookkeeping. It logs that it ran as the system for that import. Then, in one transaction, it inserts every item of the message as `failed`, reason "gave up after 4 tries: <last error kind>", with `ON CONFLICT DO NOTHING`. Items already done stay done. Then it acks. So an import whose messages ran out of retries still reaches `finished`, instead of waiting until the message expires.

### Names, logs and limits

- No KV keys or Durable Objects are added. Every message carries the tenant envelope.
- Logs: `import_queued`, `import_batch_done` (counts only), `import_stopped`, `import_dead_letter`. Each logs orgId, importId and requestId, never customer names or CSV text.

### Tests (prompts 4 to 6)

- **Unit tests:** the CSV parser (quotes, commas inside quotes, a bad header, the limits, grouping lines into orders).
- **The tool:** a valid CSV queues the right batches. A bad header records nothing. Bad items fail straight away. It writes in the caller's company only.
- **The consumer:** the same message twice gives one order. Two deliveries at once give one order. A crash mid-message (throw) followed by a retry gives exactly one order per item. A temporary error is retried, while a business error isn't.
- **Authority:** the user is removed mid-import, and then demoted mid-import. Either way the import stops with a reason and saves no more orders.
- **DLQ:** a dead message's items are marked failed, and done items stay done.
- **Tenant isolation:** the new tools join the cross-tenant suite and the data matrix. A message whose envelope names company B but whose import belongs to A writes nothing. `get_import_status` never shows another company's or user's import.
- `query-org-filter` covers the new SQL.

## Decisions for soban

1. **Who may run a bulk import?** I recommend **admins only**. One call can create hundreds of orders, which is a bigger action than `create_order`. It also gives the "demoted mid-import" test a real meaning: an admin demoted to member stops their running import. The alternative is any member, the same right as `create_order`. Then only removal stops an import.
2. **The same CSV sent twice** (for example, a client retrying the tool call) starts a second import, and its orders fail as "order number already in use", so no duplicate orders are made. I've left out extra dedupe of whole imports to keep the step small. If you want it, the tool could return the existing import when the same user sends the same CSV (same SHA-256) within 10 minutes.
