# Step 06 notes

## Branches

| Neon branch | Used for | Reached by |
| --- | --- | --- |
| `step-06` | Production: the deployed `learn-mcp-step-06` Worker | Hyperdrive config `learn-mcp-step-06-neon`; migrations with `npm run neon:migrate:production` (`.env.migrate.production`) |
| `step-06-dev` | Local development (`npm run dev`) and the parent of each test run's throwaway branch | `.env` (Hyperdrive's local string); migrations with `npm run neon:migrate` (`.env.migrate`) |

`step-06` was made from `step-05`, and `step-06-dev` from `step-06` after migration 0006, so both have the same schema, the same demo data and the same `stockroom_app` role and password. A new migration goes to `step-06-dev` first (and the tests run it on a throwaway copy), and only then to production.

## Two roles

- **Owner (`neondb_owner`)** owns the tables and runs migrations and the seed script. It can change the schema, so the Worker never uses it.
- **Connector (`stockroom_app`)**, made in SQL by `db/migrations/0006_connector_role.sql`, is the only role the Worker logs in as. It can `SELECT`, `INSERT`, `UPDATE` and `DELETE` business rows, read the old spreadsheet, and nothing else: no `CREATE`, `ALTER`, `DROP` or `TRUNCATE`, no access to `schema_migrations`, and `NOBYPASSRLS`.

Why SQL and not the Neon console: a role made in the console or the API joins `neon_superuser`, which has `BYPASSRLS`, so every row-level security policy would be skipped without any error. `test/connector-role.test.ts` reads `rolbypassrls` (and the other admin attributes, and `neon_superuser` membership) through the Worker's own connection on every run, and fails if any is true.

The password isn't in the migration, because migrations are committed. It lives in the git-ignored env files (`APP_DB_PASSWORD`) and is set with `npm run neon:set-app-password[:production]`. A branch copies its parent's roles and passwords.

## What pooling changes

Without Hyperdrive, every tool call opens a brand-new connection to Neon: a TCP connection, a TLS handshake and a password login, several round trips across the world before the first query runs. Under load, many short requests can also use up the database's connection slots.

With Hyperdrive, the Worker still opens a `pg` Client per request, but it connects to Hyperdrive, which runs next to the Worker. Hyperdrive keeps a small pool of warm connections to Neon near the database and lends one out per transaction. So:

- **Faster calls.** The handshake and login to Neon happen once per pooled connection, not once per request.
- **Fewer connections on Neon.** Many requests share a few connections (`origin_connection_limit` is 20 here), so Neon's limit isn't reached.
- **A connection is shared between transactions.** Hyperdrive pools in transaction mode: after a transaction ends, the same Neon connection may serve another request, maybe another company's. So nothing may stay set on a connection between transactions. That's why the company is set with `set_config('app.tenant_id', $1, true)` inside each transaction (the `true` means "for this transaction only"), never with a plain `SET`, which would leak to the next request (book lesson 19.9).
- Hyperdrive points at Neon's **direct** host, not the `-pooler` one, because Hyperdrive is the pooler. Locally, `npm run dev` connects straight to `step-06-dev` with no pool.

## Why query caching is off

Hyperdrive can cache the results of read queries. Its cache key is the SQL text and its parameters. It doesn't know about `app.tenant_id`, the company set earlier in the same transaction, and row-level security filters rows by that setting, not by anything in the query text.

So picture `SELECT * FROM orders ORDER BY order_date DESC LIMIT 20`, run inside a transaction where row-level security limits it to the caller's company. Company A runs it first, and the cache stores A's 20 orders. A minute later company B runs exactly the same SQL with the same parameters. The cache sees a match and returns A's orders to B without asking Neon, so the database's policy never runs. Even a query that includes the company as a parameter isn't safe to cache, since one wrong query is enough, and a stale cache can show a write one request too late.

So the config was created with `--caching-disabled` (check it with `npx wrangler hyperdrive get <id>`: `"caching": { "disabled": true }`). Every query goes to Neon, and row-level security sees every one.

## What I do by hand

- Before the first deploy: `npx wrangler secret put BETTER_AUTH_SECRET`. There's no `DATABASE_URL` secret any more: the Worker reaches Neon only through the `HYPERDRIVE` binding.
- If I change `APP_DB_PASSWORD`: run `npm run neon:set-app-password` and `npm run neon:set-app-password:production`, then `npx wrangler hyperdrive update <id> --origin-password <new password>`, and update `.env`.

## Row-level security (migration 0007)

Every table with an `org_id` (the five sales tables and the five staging tables) has:

- `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY`, so the policy also applies to the table's owner.
- One policy, `tenant_isolation`, `FOR ALL TO PUBLIC` (every role, not only `stockroom_app`), with `USING (org_id = current_setting('app.tenant_id', true))` and the same `WITH CHECK`. `USING` decides which rows a query can see, update or delete. `WITH CHECK` decides which rows it may write. With no company set, `current_setting(..., true)` is NULL, so nothing matches: the table looks empty and nothing can be written (fail closed).

**forTenant.** `src/db/tenant.ts` is the only way a tool reaches Neon: `BEGIN` (read-only for read tools), `set_config('app.tenant_id', $1, true)` with the company from the verified token, the tool's queries, then `COMMIT`. Every tool uses it, including `describe_schema`, which reads only the catalog. The queries still say `org_id = $1` as well, so the policy is a second guard, not the only one.

**Scripts as the owner.** The seed (`db/seed/copy-demo-company.sql`) works in two halves: as `demo-company` it reads into temporary tables, then as the target company it writes. The test helpers set the company the same way. One thing I found: on Neon the owner role `neondb_owner` has `BYPASSRLS`, and a `BYPASSRLS` role skips policies even when they are forced. So on Neon, `FORCE` doesn't actually stop the owner. It still matters, because it protects any role that owns a table without `BYPASSRLS`. And it's one more reason the Worker must never connect as the owner (`test/connector-role.test.ts` checks it connects as `stockroom_app`).

## Gaps row-level security doesn't cover (lesson 19.10)

| Gap | What I did | Checked by |
| --- | --- | --- |
| A "not found" that says "exists, but not yours" | One `notFound()` message in `src/tools/errors.ts`. Row-level security makes another company's row look missing, and the message is the same either way. Today's tools only list or summarize, so "not found" is an empty list, which looks the same for both. `create_order` (prompt 5) will use `notFound()` for unknown customers and products. | data matrix (B's answers hold nothing of A's) |
| `TRUNCATE` (no policy applies to it) | Revoked from `PUBLIC`, `stockroom_app` and the owner itself, on every table, and for future tables too | `row-level-security.test.ts` |
| `SECURITY DEFINER` functions | `EXECUTE` revoked from `PUBLIC` on all functions in our schemas, now and later. There are none today | `row-level-security.test.ts` |
| Views that aren't `security_invoker`, materialized views | None exist, and the connector has rights only on named tables | `row-level-security.test.ts` |
| Rows in logs and errors | `withStorage` logs only the error code, table, column and constraint (`safeErrorSummary`), never the message or detail, which can quote rows. The model gets a fixed message | `row-level-security.test.ts` (a unique violation's detail holds an email; the log line doesn't) |
| Hyperdrive's cache | Off (see above) | `npx wrangler hyperdrive get` |

## Three planted bugs, and which check catches each

I planted each bug, ran the checks, then removed it (`grep -rn PLANTED src db` is empty).

| Planted bug | Data matrix (`data-matrix.test.ts`) | Policy shape (`row-level-security.test.ts`) | Query check (`query-org-filter.test.ts`) |
| --- | --- | --- | --- |
| 1. `ALTER POLICY tenant_isolation ON categories WITH CHECK (true)` | **Caught.** As company B, inserting a category for company A was written instead of refused (`expected 'written' to be '42501'`) | **Caught.** `WITH CHECK` was `true` instead of the tenant comparison | Not caught (the queries are fine) |
| 2. `get_sales_summary` queries through `withDb` instead of `forTenant` | **Caught.** With no company set, row-level security hid everything, so company A no longer saw its own rows (`should show A's own marked rows`) | Not caught | **Caught.** The import check found `src/tools/get-sales-summary.ts` importing `src/db/client` |
| 3. The product summary query loses `org_id = $1` | **Not caught.** Every matrix test passed: the policy still hid A's rows from B, so nothing leaked | Not caught | **Caught.** Run as the owner (which bypasses the policies) for a company with no data, the query returned other companies' rows |

Why bug 1 needs `WITH CHECK (true)` and not a missing `WITH CHECK`: a policy with no `WITH CHECK` makes PostgreSQL check new rows with its `USING` expression, so it would still refuse A's row.

Why bug 2 doesn't leak: outside `forTenant` no company is set, and the policy fails closed. So the bug shows up as "my own data is gone", which is why the matrix also checks that A still sees its own rows. Without that check, a tool that returns nothing would pass every leak test.

Why bug 3 needs its own check: the matrix looks at what comes out, and row-level security makes the output correct even though the query is wrong. The query check takes the policy away (the owner has `BYPASSRLS` on Neon) and asks each query, for an empty company, for its rows. A correct query returns nothing, and a query missing its filter returns everyone's. The check also fails if a sales module exports a query it doesn't cover, so new queries can't skip it.

## create_order (prompt 5)

- **One transaction.** `create_order` runs inside `forTenant`: find the customer, lock and read the products, insert the order, insert the lines. If any step fails, everything rolls back, so there's never an order without its lines (tested by forcing a failure after the order insert).
- **Prices come from the database, not the model.** The input has no price field (an extra field is refused). The line insert copies `products.list_price` into `order_items.unit_price` in the same SQL statement, and the products are read `FOR SHARE`, so the price can't change mid-order. This is the "copy we keep on purpose" from step 5: the line keeps the price it was sold at.
- **Duplicate order numbers.** The insert uses `ON CONFLICT (org_id, order_number) DO NOTHING`. No row back means the number is taken, and the tool says so clearly instead of failing with a database error. Numbers are per company, so another company can use the same number.
- **Not found.** An unknown customer or product, or one that belongs to another company, gets the same `notFound` message, so nobody can probe another company's names.
- **Annotations.** `readOnlyHint: false` (it writes), `destructiveHint: false` (it only adds, never changes or deletes), `idempotentHint: false` (a second call errors instead of doing nothing).
- **Checks.** `test/create-order.test.ts` (happy path, duplicate, not found, bad input, rollback). The data matrix calls it as company B with A's customer (by name and email) and A's product, and the query check runs its lookups and line insert with row-level security bypassed.

## Production

- **Live MCP URL:** https://learn-mcp-step-06.soban-mcp.workers.dev/mcp
- Migrations 0001 to 0007 are applied to `step-06` (`npm run neon:migrate:production`), and the D1 sign-in database `learn-mcp-step-06-auth` has its tables.
- `BETTER_AUTH_SECRET` is a Worker secret, separate from the local one. There is no database secret: the Worker reaches Neon only through the `HYPERDRIVE` binding.

### First time: get data into my company

Step 06 has its own sign-in database, so my step 05 account doesn't exist here.

1. In Claude, add the connector `https://learn-mcp-step-06.soban-mcp.workers.dev/mcp`, sign up and choose (or create) my company.
2. Find my company's ID: `npx wrangler d1 execute learn-mcp-step-06-auth --remote --command "SELECT id, name FROM organization"`
3. Copy the demo sales into it: `npm run seed:my-company:production -- <company-id>`
4. Add the same URL in ChatGPT as a custom MCP server (ChatGPT Plugins, formerly developer mode) and sign in with the same account.

### Prompts to try (Claude and ChatGPT)

Paging through orders:
- "Show me my latest orders."
- "Show me the next page." (repeat until it says there are no more)
- "List the orders from Karachi Foods in 2026, 5 per page, then show me the next page."
- "Which orders between 1 June and 30 June 2026 included cooking oil?"

Summaries:
- "Summarize my sales by month for 2026."
- "Who are my top 5 customers by revenue, and what share of revenue is each?"
- "Which products sold best between January and March 2026?"

Creating an order:
- "Create order WEB-1001 for Lahore Mart dated today: 3 Cooking Oil 5L and 10 Sugar 1kg."
- "Show me order WEB-1001 in my latest orders."
- "Create order WEB-1001 again." (should be refused as a duplicate, not create a second order)
- "Create order WEB-1002 for Lahore Mart: 2 Unicorn Milk." (should say no such product, and save nothing)

Checking isolation:
- Sign in with a second account in another company and ask "Show me my latest orders": it must see none of the first company's orders.

### How I confirm requests go through Hyperdrive

1. **Neon sees Hyperdrive's pool, not one connection per call.** Right after a few tool calls, run `npm run neon:connections:production`. It lists the sessions on `step-06` logged in as `stockroom_app`. Only the Hyperdrive config has that password for this branch (local dev uses `step-06-dev`), so these sessions are Hyperdrive's. Make 10 more calls and run it again: the number of sessions stays small, and `connected_for` keeps growing, because Hyperdrive reuses the same connections.
2. **Hyperdrive's own metrics.** Cloudflare dashboard, Storage & databases, Hyperdrive, `learn-mcp-step-06-neon`, Metrics: the query count goes up with each tool call, and every query is uncached (caching is disabled).
3. **The config itself.** `npx wrangler hyperdrive get a608d5c66bb64459b0d227d6100f653a` shows `"user": "stockroom_app"`, the `step-06` host and `"caching": { "disabled": true }`.
4. **Worker logs.** Workers & Pages, `learn-mcp-step-06`, Logs (or `npx wrangler tail learn-mcp-step-06`). A tool call shows its request. A database failure shows only an error code and table name, never row data.

### Tested in production (2026-12-08)

- **Company picker.** With only one company, sign-in picks it for me and shows no picker. To test the picker, I added a second company (`Second Test Company`) with me as admin in D1, then disconnected and reconnected the connector in Claude. After sign-in, the "choose a company" page listed both companies. The consent screen then named the chosen company ("use your Stockroom account in Second Test Company").
- **Isolation between companies.** Connected as Second Test Company, "show me latest orders" returned no orders, because that company has no sales. Reconnected as deen's company, the 234 seeded orders came back. Same person, different company, different data: the company comes only from the token chosen at sign-in, and row-level security keeps the rest out.
- Afterwards I removed the test company: `npx wrangler d1 execute learn-mcp-step-06-auth --remote --command "DELETE FROM organization WHERE id = 'second-test-co'"`.
