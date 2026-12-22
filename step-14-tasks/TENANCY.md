# Tenancy decision record: learn-mcp-step-08

**Status:** decided 2026-12-09 (step 7, prompt 2). The comparison and the plan come before any code change. Test results are added in prompt 7.

## The decision in one paragraph

Every Stockroom customer company starts in **shared tables with row-level security** (RLS) in one Neon database, the model this server has used since step 6. A company moves to a **dedicated Neon database** (the enterprise tier) only for a reason we can write down: a contract that requires it, a data-residency rule, its own backup or restore schedule, or enough traffic to slow the other companies. Tool code is the same in both tiers. A tenant router picks the database, and the company always comes from the verified token, never from a tool argument.

This follows the book's rule to "start every company in shared tables" (lesson 19.7) and its sign-in rule to start every company in one shared connector (lesson 18.9).

## The three ways to keep companies apart

| | Shared schema + RLS | Schema per tenant | Database (or Neon project) per tenant |
| --- | --- | --- | --- |
| **How it works** | One set of tables. Every row has `org_id`. A policy compares it with `app.tenant_id`, set for one transaction. | One database, one Postgres schema per company (`acme.orders`, `beta.orders`). The connection's `search_path` picks the schema. | Each company gets its own database. On Neon this is best done as its own project, with its own compute and storage. |
| **Isolation** | Logical. The database enforces it on every row, so a forgotten `WHERE` still returns only the company's rows. It is only as strong as the policies, the role (no `BYPASSRLS`) and the one place that sets the company. | Logical, and weaker in practice. A wrong `search_path` reads another company's tables, and nothing in the rows stops it. | Physical. A bug in one company's connection cannot reach another company's rows. The router still has to pick the right database. |
| **Cost per extra company** | A few rows. Almost nothing. | A set of tables in the catalog. Thousands of schemas strain Postgres's catalog and tooling. | A database, often with its own compute. Neon scales idle computes to zero, which makes idle projects cheap, but each still counts against plan limits. |
| **Migrations** | Run once. | Run once per schema. A failure halfway leaves companies on different versions. | Run once per database, so you need a runner that loops over every tenant database and records each one's version. |
| **Noisy neighbours** | One heavy company slows the others, because they share compute, connections and tables. Per-company rate limits help (lesson 18.12, rule 5). | The same as shared, because there's one database and one compute. | None at the database level. With a project per tenant, each company has its own compute. |
| **Backups and restore** | One backup for everyone. Restoring one company means a point-in-time branch, then copying back only its rows by `org_id`. | Copy or drop one schema. Neon says this approach limits per-tenant point-in-time restore. | Each database has its own point-in-time restore and backup schedule, with no effect on other companies. |
| **Compliance and residency** | Every company's data is in one region and one database. Export and delete go by `org_id` and need proof that zero rows remain. | Same region as everyone else. Export and delete are one schema. | Each Neon project can sit in the region a contract names. Export and delete mean handing over or dropping one database. |
| **Connections** | One Hyperdrive config for all shared companies. | One config, but `search_path` must be set per transaction, the same kind of leak risk as lesson 19.9. | One Hyperdrive config per database (Cloudflare's Neon guide). |
| **When to use it** | The default, for the many small distributors and retailers Stockroom serves. | Not used. Neon "generally [doesn't] recommend" it for SaaS. | Enterprise tier, when the company has a written reason. |

### Why we don't follow Neon's "project per tenant" for everyone

Neon's multitenancy guide recommends one project per user because it gives full isolation, per-tenant restore and per-tenant regions. It also calls shared schema with RLS "a good starting point". We keep shared tables as the default for four reasons:

1. **Stockroom's customers are small.** Most are distributors with a few users and modest data. A project each would add many Hyperdrive configs, migration runs and secrets, for isolation they haven't asked for.
2. **One migration, one version.** Every shared company is always on the same schema, so there's no halfway state.
3. **RLS is already built and tested.** Step 6 added forced RLS, a connector role without `BYPASSRLS`, one `forTenant` helper and planted-bug tests. The shared tier reuses all of it.
4. **The enterprise tier keeps Neon's benefits for companies that need them.** It gives them their own database, restore, region and compute, and costs nothing for the companies that don't.

### What the enterprise tier looks like here

- **Where it lives:** for a real client, its own Neon project in the region its contract names. That gives it its own compute (no noisy neighbours), its own point-in-time restore and its own residency. For the bootcamp demo in prompt 4, a separate database or project on our account stands in for it.
- **Same schema:** the same numbered migrations in `db/migrations/`, applied by a runner that loops over every tenant database (prompt 4).
- **Same rules inside:** RLS stays on in the dedicated database too, with the same `stockroom_app` role and `forTenant` transaction. There is one tenant there, so RLS is a second wall, not the only one. The code also stays identical, so no tool has a "dedicated" branch.
- **Own Hyperdrive config,** with query caching off (lesson 19.9).

### How the router works (built in prompt 4)

- **`public.tenants`** (migrations 0008 and 0009) lives in the shared database: `org_id`, `tier` (`shared` or `dedicated`), `database_binding` (a Hyperdrive binding name such as `HYPERDRIVE_ENTERPRISE_DEMO`, never a connection string) and `reason`. A company with no row is shared. Row-level security is forced on it, and the Worker's role may only `SELECT` its own company's row, so a tool bug can't move a company. Only the operator script writes it: `npm run tenant:set-tier -- <orgId> dedicated HYPERDRIVE_ENTERPRISE_DEMO "<reason>"`.
- **`src/db/router.ts`** reads the placement once per request (in `resolveTenant`), and it goes into the tenant context as `tier` and `database`. `forTenant()` opens its transaction on that binding. Tools and their SQL never mention a tier or a binding, and `test/tenant-router.test.ts` reads their source to check that.
- **Fails closed:** if a company's row names a binding this Worker doesn't have, the request gets a 503. It never falls back to the shared database.
- **The dedicated demo database** is a separate Neon project, `learn-mcp-step-07-enterprise` (the same region, `aws-us-east-2`); step 8 uses its `step-08` and `step-08-dev` branches (made from `production` and `dev`), its own `stockroom_app` password and its own Hyperdrive config `learn-mcp-step-08-enterprise-demo` (caching off). In the tests, a second database on the run's throwaway branch stands in for it.
- **Migrations:** `npm run neon:migrate:all` migrates the shared database, then every `DEDICATED_DATABASE_URL_<BINDING>` in the env file. It stops if the tenants table places a company on a binding that has no URL.
- **Cost:** the placement lookup is one more short read-only transaction on every request. Prompt 5 can cache it in Workers KV under `tenantKey(ctx, "placement")` if latency matters. Moving a company would then wait out the cache's lifetime before deleting its shared rows.

### When a company moves tiers

A company moves to dedicated only with a written reason in its row of the `tenants` table (prompt 4):

- a contract requires a database of its own, or its own backup schedule;
- data must stay in a named country or region;
- its traffic or data size slows the other companies (seen in metrics, not guessed).

Moving it means: create the database, migrate it, copy the company's rows in one transaction, check the counts, switch its `tenants` row, then delete its rows from the shared tables and prove zero remain (lesson 19.11).

## Rules that hold in every tier

1. **The company comes only from the verified token** (`org_id` claim). No tool, resource or prompt takes a company or user ID as input. There's no "switch company" tool. To work in another company, you reconnect (lesson 18.10).
2. **Membership and role are re-checked against the database on every request,** so a removed or demoted person loses access on their next call, not when their token runs out.
3. **One tool call, one transaction, company set for that transaction only** with `set_config('app.tenant_id', $1, true)`, through `forTenant` (lesson 19.9).
4. **Every query also says `org_id = $1`.** RLS is the second guard, not the only one.
5. **Every key that names company data starts with the company:** `org:<orgId>:...` for KV, Durable Objects, caches and logs, built by `tenantKey(ctx, ...)` and `tenantObjectName(ctx)`.
6. **Background work carries a tenant envelope** `{ orgId, userId, requestId }`. The handler re-checks membership and role before each consequential action.
7. **"Not found" reads the same** whether the row belongs to another company or doesn't exist.
8. **Hyperdrive query caching is off** on every config, shared and dedicated.
9. **Logs name the company and person, never rows, inputs, results, SQL, tokens or connection strings.**

## Where this server touches company data, and how each place gets the tenant

This is the map of the server as copied from step 6, with the plan for steps 3 to 5 of this step.

### The request path (where the tenant is decided)

| Place | Today (from step 6) | Plan |
| --- | --- | --- |
| Sign-in: `src/auth/auth.ts` (`postLogin`, `consentReferenceId`, `customAccessTokenClaims`) and the `/select-company` page | The user picks a company they belong to. Membership is re-checked, and the company becomes the consent's reference and the token's `org_id` claim. | No change. This is the only place a company is chosen. |
| `/mcp` entry: `src/auth/protect-mcp.ts` then `resolveCaller` in `src/auth/caller.ts` | Verifies the token, reads `sub` and `org_id`, and reads the **current** role from D1's `member` table on every request. A non-member gets 403. | Becomes the **tenant module** (prompt 3): `resolveTenant()` returns `{ orgId, userId, role, tier, requestId }` once per request. `tier` comes from the new `tenants` table, and `requestId` is a fresh ID for logs and envelopes. It rides in `AuthInfo.extra` as today, and handlers read it with `getTenant(ctx)`. |
| Refresh tokens | A refresh re-issues a token for the same company. Lesson 18.14 notes that a refused refresh can leave the refresh token in place. | `remove_member` (prompt 5) also deletes that person's refresh tokens and consent for the company. A demotion deletes them too, so their next token is minted fresh. |

### Tools (Neon business data)

All six run through `forTenant(ctx, ...)` in `src/db/tenant.ts`, which reads `orgId` from the caller and sets it per transaction.

| Tool | Data it touches | Plan |
| --- | --- | --- |
| `describe_schema` | Table and constraint metadata only, no company rows. Runs through `forTenant` so there's one way into the database. | Unchanged. Through the router it describes the tenant's own database. |
| `answer_business_question` | Orders, lines, products, categories, customers | `forTenant` takes the tenant context and asks the **tenant router** (prompt 4) for the right database client: shared Hyperdrive for shared tier, the company's own Hyperdrive for dedicated. The SQL doesn't change. |
| `compare_designs` | `staging.flat_sales` and the 3NF tables | Same as above. |
| `list_orders` | Orders, customers, lines | Same as above. **Gap:** its page cursor is plain base64 JSON with no company or user in it. RLS makes a stolen cursor point at nothing, but lesson 18.12 (rule 4) says a page handle should be bound to company and person and refused otherwise. Plan: seal the cursor with HMAC over `{ orgId, userId, filters, position }` and refuse a mismatch with a clear message. |
| `get_sales_summary` | Orders, lines, products, customers | Same as `answer_business_question`. |
| `create_order` | Writes orders and order lines | Same, in one write transaction. Role check: stays open to members (it is a sales action). |

### Tools (D1 auth data)

| Tool | Data | Plan |
| --- | --- | --- |
| `list_company_members` (admin) | `member` and `user` rows in D1, filtered by `caller.orgId` | Reads `orgId` and `role` from `getTenant(ctx)`. The admin check stays inside the tool, against the live role. |
| New in prompt 5: `list_my_companies` | The caller's own memberships (names only) | Uses `userId` from the context only. It tells the user to reconnect to switch, and changes nothing. |
| New in prompt 5: `invite_member`, `remove_member` (admin) | `invitation` and `member` rows | Write through Better Auth's adapter with `orgId` from the context, after checking the live admin role. Removal also deletes the person's refresh tokens and consent. An invitation is accepted only by a signed-in user whose verified email matches it (the server sends no email). |

### Settings (new in prompt 5)

| Place | Plan |
| --- | --- |
| `company_settings` table in Neon | One row per company (currency, fiscal year start, sales threshold), with `org_id` in the key, forced RLS and the same policy as every other table. A company with no row is a loading error, not a silent default (lesson 19.11). |
| `get_company_settings`, `update_company_settings` (admin) | Read and write through `forTenant`. |
| Workers KV cache | **Not bound yet** (step 6 has no KV). Add a `SETTINGS_CACHE` namespace `learn-mcp-step-08-settings`. The key is `tenantKey(ctx, "settings")`, which gives `org:<orgId>:settings`, with a short TTL. The cache entry is deleted on update. |

### Resources and prompts

| Place | Today | Plan |
| --- | --- | --- |
| MCP resources | None registered. `resources/list` is already marked `cacheScope: "private"`, `ttlMs: 0`. | Any resource added later reads the tenant from `getTenant(ctx)`, never from its URI. A URI naming another company's record gets the same "not found". |
| MCP prompts | None registered in step 6 (the notes prompts from step 3 were dropped with the notes). | The same rule: tenant from the context only. |

### Logs

| Place | Today | Plan |
| --- | --- | --- |
| `src/db/client.ts` | `console.error` with the driver's error message on a connection error | Keep. It holds no rows and no connection string. |
| `src/tools/errors.ts` (`safeErrorSummary`) | Logs the kind of a database error, never its detail (which can quote data) | Keep, and add `orgId`, `userId` and `requestId` to the line. |
| Per tool call | **Gap:** no line per call today. | One structured log line per tool call, refusals included: `orgId`, `userId`, `requestId`, tool, outcome, duration. Never the token, inputs or results (lesson 18.12, rule 6). |

### Scripts and migrations (operator side, not tools)

| Place | Today | Plan |
| --- | --- | --- |
| `scripts/migrate.ts` | Migrates one database (`DIRECT_DATABASE_URL`) | `npm run neon:migrate:all` (prompt 4) loops over the shared database and every dedicated one, and stops on the first failure. |
| `scripts/seed-my-company.ts` | Takes a company ID on the command line and copies demo data into it | Stays an operator script. A company ID as input is fine here, because only the platform operator runs it, never the model. |

### Later steps (helpers ready now)

| Place | Plan |
| --- | --- |
| Durable Objects (step 11) | Named with `tenantObjectName(ctx)`, which gives `org:<orgId>:user:<userId>`. Never from tool input. |
| Queues, Workflows, Tasks, Events (steps 12 to 15) | Carry a `TenantEnvelope` `{ orgId, userId, requestId }`. The handler re-checks membership and role before each write. |

## Gaps this map found

1. `list_orders` cursors are not bound to company and person. Still open: RLS makes another company's cursor point at nothing, and sealing it is planned with the security hardening in step 16.
2. There is no log line per tool call. Still open: the tenant context now carries a `requestId` for it, and the per-call log line (company, user, tool, outcome, duration) comes with observability in step 17.
3. Removing a member didn't delete their refresh tokens. **Fixed** in `remove_member` (prompt 5), and tested by refreshing after removal.
4. The request context had no tier or `requestId`. **Fixed** in the tenant module (prompt 3) and the router (prompt 4).

## Limits written down

- **Invitations need a verified, matching email.** The server sends no email, so it can never prove that someone controls an address. An invitation (made by `invite_member`, accepted on `/accept-invitation`) is accepted only by a user who is signed in in their own browser, whose account email is the invited one, **and** whose email is verified. Better Auth's organization plugin enforces this (`requireEmailVerificationOnInvitation: true` in `src/auth/auth.ts`). Without the verified rule, anyone could sign up as the invited address and join the company.
  - Who verifies an address today: the platform operator, after checking out of band that the person controls it, with `npm run user:verify-email[:production] -- <email>`. Later, an identity provider that has verified the address (single sign-on, prompt 6) can vouch for it instead.
  - The admin passes the accept link on themselves. The link alone is not enough: it only works for the invited, verified address, and it expires after 48 hours.
  - Re-inviting an address renews its one open invitation, so there's never more than one open link per address and company.
- **Removing a member** deletes their member row (refused on their next call), plus their refresh tokens, access-token records and consent for that company, so their app can't quietly get a new token. Their account and other companies are untouched. An admin can't remove themselves, so a company always keeps the admin who asked.
- **No tool switches companies.** `list_my_companies` shows the user's companies (names and roles, no IDs) and says to reconnect and choose another one. A token speaks for one company for its whole life.
- **Settings cache.** `get_company_settings` reads Workers KV under `org:<orgId>:settings` (built by `tenantKey`), falling back to Neon. `update_company_settings` writes Neon in one transaction, then deletes the key. KV is eventually consistent, so another location may serve the old value for up to about a minute. That's fine for settings, and it's why nothing that must be exact is cached. A company with no settings row gets a clear "no settings yet" answer, never a default.
- **Timing** differences between "another company's row" and "no row" are not tested, the same accepted risk as lesson 19.10.
- **A person in two companies** has two separate connections (two tokens). Switching means reconnecting and picking the other company.

## Isolation test results (test/tenancy/)

`test/tenancy/cross-tenant.test.ts` runs with `npm test`. It builds two companies, each with an admin, a member, the demo sales and some marked rows that only that company has ("Secret S ..." and "Secret D ...", plus its own sales threshold):

- **S, shared tier:** its rows are in the shared database.
- **D, dedicated tier:** its rows are in its own database (`HYPERDRIVE_ENTERPRISE_DEMO`).

Every attack runs both ways, S against D and D against S. An attack fails if the attacker gets back its own data, a refusal or nothing. It passes, and the test fails, if the answer holds any of the victim's marked values, its company ID or its admin's user ID.

Last run 2026-12-09: **21 of 21 passed**, and the full `npm test` passed 192 of 192.

| Attack | What the attacker tried | Result |
| --- | --- | --- |
| Every tool | Each of the 12 tools, with arguments aimed at the victim: its customer, product and email names, its order number, invitations and removals of its people. A coverage test fails if a new tool isn't added. | Blocked. Only the attacker's own data came back; orders against the victim's customer or product were refused; the victim's rows, settings and members were unchanged |
| Guessed order ID | A `list_orders` cursor built to continue "after the victim's order" | Blocked. It pages the attacker's own orders only |
| Note and resource URIs, prompts | `resources/list`, `prompts/list`, `resources/read` of guessed `notes://`, `stockroom://`, `ui://` and `kv://` URIs with the victim's ID, `prompts/get` | Blocked. The server offers no resources or prompts (the notes left in step 5), so every request is "Method not found" |
| KV keys | Reading cached settings; building a key part that climbs into another company's keys | Blocked. Every key starts with `org:<orgId>:`, each holds its own company's value, and an unsafe part throws |
| WHERE clause removed | Raw SQL as the Worker's role with no `WHERE` on all 8 company tables, in both databases, with the company set; with no company set; inserting the victim's row | Blocked. Row-level security returned exactly the attacker's own count, 0 foreign rows, 0 rows with no company set, and refused the insert (42501) |
| Switching companies | `organization/set-active` for the victim's company from a browser session; a token signed with the server's real keys naming the victim's company; `org_id` passed as a tool argument | Blocked. The sign-in server refused, the membership check returned 403, and the argument changed nothing |
| Access after removal | A member of each company calls a tool, is removed, and calls again with the same token, then refreshes | Blocked. 403 "no longer a member" on the next call, and the refresh failed |

**Can it fail?** A planted bug (one settings cache key for every company) made the KV test fail, and putting the code back made it pass. The earlier planted bugs (skipping the membership check; sending every company to the shared database; leaving tokens behind after removal; not clearing the cache) were each caught by their own tests.

**Cost.** Each local connection to Neon takes about 2.5 seconds, so this suite takes about 16 minutes and the whole `npm test` about 19. For that reason the per-test time limit is now 5 minutes (`vitest.config.ts`). In production, Hyperdrive pools connections, so this cost is mostly local.

## Sources

- Neon: [Multitenancy guide](https://neon.com/docs/guides/multitenancy)
- Book: [18.9](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/what-a-tenant-is/), [18.10](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/where-the-tenant-comes-from/), [18.12](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/what-else-carries-the-company/), [18.14](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/a-companys-life/), [19.7](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/three-ways-to-keep-data-apart/), [19.9](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/one-company-per-transaction/), [19.10](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/where-the-guarantee-stops/), [19.11](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/each-companys-own-rules-and-data/), [19.12](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/proving-the-data-stays-apart/)
- Cloudflare: [Hyperdrive with Neon](https://developers.cloudflare.com/hyperdrive/examples/connect-to-postgres/postgres-database-providers/neon/)
