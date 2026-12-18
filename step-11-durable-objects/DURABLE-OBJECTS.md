# Step 11 plan: a UserState Durable Object

This is the plan for adding per-user state to the step 11 server. Nothing in it is built yet. Sources, read on 2026-12-17: [What are Durable Objects?](https://developers.cloudflare.com/durable-objects/concepts/what-are-durable-objects/), [Namespace API](https://developers.cloudflare.com/durable-objects/api/namespace/), [SQLite storage API](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/), [Alarms](https://developers.cloudflare.com/durable-objects/api/alarms/), [Rules of Durable Objects](https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects/) and the [MCP handler API](https://developers.cloudflare.com/agents/model-context-protocol/apis/handler-api/).

## Durable Objects in plain words

- **Naming.** A Durable Object is one instance of a class with a name. `env.USER_STATE.getByName("org:A:user:alice")` always reaches the same instance, wherever in the world the request comes from. Cloudflare creates the instance on first use, so the code never creates or deletes objects. The same name always gives the same object, so the name is the security boundary: whoever controls the name controls whose data is read.
- **Storage.** Each object has its own private storage, here SQLite (`ctx.storage.sql`). Only that object can read it. Storage survives restarts and idle periods. The object's in-memory fields don't: they are lost when it goes idle, so anything that matters is written to storage.
- **Consistency.** Each object runs one request at a time (single-threaded), and its storage is strongly consistent. If two tool calls for the same user arrive together, one finishes its read and write before the other starts, as long as there's no `await` on outside work (a `fetch`, Neon) between them. SQLite calls are synchronous, so "read the count, check it, add one" can't be split by another request. That's what makes an exact rate limit possible. KV can't do this, because it may serve a value about a minute old.
- **Alarms.** An object can set one alarm (`ctx.storage.setAlarm(time)`). At that time Cloudflare wakes the object and calls its `alarm()` method, even if no request arrives. Alarms run at least once and are retried if they throw, so the handler must be safe to run twice. Setting a new alarm replaces the old one.

## The UserState object

**Where it lives.** It goes in `src/state/user-state.ts` as `export class UserState extends DurableObject<Env>`. It is exported from `src/index.ts`, declared in `cloudflare.config.ts` as a SQLite-backed Durable Object with a `USER_STATE` binding, and runs in the same Worker as `/mcp`. Prompt 3 will check cf 1.1.0's exact `exports.durableObject({ storage: "sqlite" })` and binding syntax.

**One per signed-in user, named by the tenant helper.** The name comes from `tenantObjectName(tenant)` in `src/tenant/keys.ts`, which already exists and gives `org:<orgId>:user:<userId>`. The company and user come from the verified token through step 7's `resolveTenant` (membership and role are re-checked on every request), never from tool input. As a second guard, the object stores its `orgId` and `userId` on first use and refuses any call made with different ones.

**Storage (SQLite, created in the constructor inside `blockConcurrencyWhile`):**

| Table | Holds |
| --- | --- |
| `owner` | `org_id`, `user_id` (written once) |
| `draft` | one row: `customer`, `order_date`, `submitting_order_number`, `updated_at` |
| `draft_lines` | `product` (primary key, case-folded), `quantity`, at most 50 lines like `create_order` |
| `rate_window` | `bucket` (`write`), `window_start`, `count` |

**RPC methods** (called from tools through the stub, with no HTTP routing):
- `checkWriteLimit()` returns `{ allowed, remaining, retryAfterSeconds }`. It uses a fixed 60-second window and allows **20 writes a minute per user**, the number in the step's ask. It reads and updates in one synchronous block, so two parallel calls can never both take the last slot.
- `getDraft()`, `addLine(product, quantity, customer?, orderDate?)` (adds to the quantity if the product is already there), `clearDraft()`.
- `beginSubmit(orderNumber)` returns the draft and records the order number. `finishSubmit(orderNumber)` clears the draft only if that number matches.

**Alarm.** Every draft write sets the alarm to `updated_at + 24 hours`. `alarm()` deletes the draft if it really hasn't been touched for 24 hours, and does nothing otherwise, so running it twice is safe. It also removes old rate-limit windows. Each object has one alarm, and that one is enough.

## Tools

| Tool | What it does | Annotations |
| --- | --- | --- |
| `add_to_draft` | adds a product line (and optionally the customer and date) to the caller's draft | readOnly false, destructive false, idempotent false |
| `view_draft` | shows the draft, its lines and an estimated total from current prices | readOnly true |
| `clear_draft` | empties the draft | destructive true, idempotent true |
| `submit_draft` | validates, then saves the order to Neon with `create_order`'s logic, then clears the draft | readOnly false, destructive false, idempotent true (by order number) |

- **Shared order logic.** The body of `create_order` moves into one function, `createOrder(tenant, input)` in `src/sales/create-order.ts`. The `create_order` tool and `submit_draft` both call it, so prices, row-level security, the transaction and "order and lines together or nothing" stay in one place.
- **Safe retry.** `submit_draft` records the order number in the object, writes to Neon, then clears the draft. If the network fails after the order is saved but before the draft is cleared, the retry gets "already exists" from Neon's unique order number. The draft still has the same number recorded, so the tool treats that as already saved, clears the draft and reports the existing order. It never creates a duplicate and never loses the draft.
- **Rate limit on every write tool.** One helper, `enforceWriteLimit(ctx)`, runs first in every write tool: `create_order`, the four draft tools apart from `view_draft`, `update_company_settings`, `add_policy_document`, the company playbook update, and invite and remove member. When the limit is hit it returns a recoverable tool error ("Limit of 20 changes a minute reached. Try again in N seconds.") with `retry_after_seconds` in the structured content. Read tools aren't limited.

## Stateless /mcp, and how this differs from McpAgent

- **`/mcp` stays stateless.** `createMcpHandler(createServer, { route: "/mcp" })` stays created once at module level in `src/index.ts`, and every request still builds a fresh server with no protocol session (the handler API: version, identity and capabilities travel with each request). Nothing goes in Worker memory. The tools reach the user's object by name for each call.
- **The old `McpAgent` pattern** made one Durable Object for each MCP connection (session). The protocol state lived inside that object, every request for the session was pinned to it, and data stored "in the session" disappeared when the client reconnected or a new chat started. The 2026-07-28 spec removed protocol sessions, and `McpAgent` is deprecated.
- **UserState** is keyed by who the user is (verified company and user), not by a connection. It holds application data (a draft and a counter) behind that authenticated name, which the handler docs recommend ("store cross-request data behind an authenticated handle in a Durable Object"). So the same draft is there in a new chat, in another Worker copy, and in Claude and ChatGPT alike. A per-user limit also can't be dodged by opening more sessions.

## Tests (prompt 5 onward, in the Workers runtime)

- 20 writes in parallel pass and the 21st is refused with a retry time, run inside the real object.
- Alice's draft is invisible to Bob, and to Alice in another company (cross-tenant suite).
- The alarm clears a draft that's a day old and keeps one that's newer (`runDurableObjectAlarm`).
- A `submit_draft` retry after a failure between saving and clearing creates no duplicate order.
- A removed member is refused before the object is reached.

## Decisions for soban

- The limit: 20 writes a minute per user, counted in a fixed window. A sliding window is fairer at the window's edges but more code. Per-company plan limits come in step 20.
- Drafts expire after 24 hours untouched, as the step asks.
