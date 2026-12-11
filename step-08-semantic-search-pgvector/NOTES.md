# Step 08 notes

Live server: `https://learn-mcp-step-08.soban-mcp.workers.dev/mcp`

Project defence video: _add the link here_

## What step 8 adds

Search by meaning over each company's own sales policies and product descriptions. A user asks in their own words ("Can I knock 12% off for a brand new client?"), the server finds the company's closest rules, and the model answers by citing them ("Discount policy, line 7"). If nothing is close enough, the search abstains and the model says the policies don't cover it. Admins can add or replace a policy. Everything stays inside the signed-in company, in the shared database under row-level security and in the dedicated one.

## Retrieval results (`npm run eval:retrieval`)

Twelve questions in `evals/retrieval.json`, six per company: five the policies answer and one off-topic.

| Model | Threshold | Found in the top three | Abstained when it should |
| --- | --- | --- | --- |
| `@cf/baai/bge-m3` (production) | **0.50** | 10 of 10 | 2 of 2 |
| `test-lexicon-v1` (tests and CI) | 0.30 | 10 of 10 | 2 of 2 |

**Why 0.50:** with bge-m3, every threshold from 0.40 to 0.60 scores 10 of 10 and 2 of 2. The weakest right answer scored 0.600 and the strongest off-topic match 0.392, so 0.50 sits in the middle with about 0.1 of room on each side.

**Known weakness:** off-topic questions that sound like business don't always abstain ("staff annual leave" scored 0.51 for the enterprise company, "free delivery" 0.56), so they return unrelated rules. The tool description tells the model to let the rule's own words decide, so it should still say the rules don't answer. The question set has only clearly off-topic questions, so it doesn't measure this yet.

**Hybrid search:** not added. On three product-code questions ("1.5L x6", "Size 4 (40)", "900g"), search by meaning with bge-m3 found all three in first place, the same as search by words, and hybrid never found more (`npm run compare:products`).

**Index:** at this size Postgres doesn't use the HNSW index: it scans the company's 17 rules exactly in 0.26 ms. With 20,000 passages in one company, the search took 121 ms without the index and 8 ms with it (`npm run explain:search -- --scale 20000 --share 1`). Details, plans and the cost per 1,000 passages are in `RETRIEVAL.md`.

## How a search works, end to end

1. **The user asks** in Claude or ChatGPT. The model picks `search_sales_policy` (or `find_products`) and sends only the question. No tool takes a company or user ID.
2. **Sign-in check** (`src/auth/protect-mcp.ts`, `src/tenant/context.ts`): the token is verified and the company, user, role and tier are resolved once for the request. Membership and role are re-checked in the database.
3. **Embed the question** (`src/embeddings/embed.ts`): the Worker's `AI` binding runs bge-m3 and gets 1,024 numbers. It fails loudly unless every vector has exactly 1,024. This happens before any database connection opens.
4. **One read-only transaction for the company** (`src/db/tenant.ts`, `forTenant`): the tenant router picks the company's database (shared `HYPERDRIVE` or dedicated `HYPERDRIVE_ENTERPRISE_DEMO`), opens a transaction and sets `app.tenant_id` for this transaction only. Row-level security then hides every other company's rows.
5. **Nearest rules** (`src/policy/search.ts`): `ORDER BY embedding <=> question LIMIT 3`, filtered by `org_id` and by the same embeddings model, as a second guard. Similarity is 1 minus the cosine distance.
6. **Cite or abstain** (`src/embeddings/vectors.ts`): if the best match is below the threshold, no passages come back, `abstained: true`, and a message tells the model to say the policies don't cover it. Otherwise each result carries document, title, line and similarity.
7. **The model answers**, citing "Title, line N". The tool description tells it the rule's own words decide amounts.

**Adding a policy** (`add_policy_document`, admins only):
1. A member is refused with a 403-style error.
2. The text is split into one passage per numbered rule (`src/policy/split.ts`). A document over 20,000 characters, with more than 50 rules or with no rules is refused with a clear message.
3. The rules are embedded before the transaction opens.
4. One transaction locks the document, raises its version if the text changed, and deletes the old rules before inserting the new ones (`src/policy/documents.ts`).

**Loading policies from files** (`npm run embed[:production] -- <orgId>=standard <orgId>=enterprise`) runs on my machine. It calls Workers AI over REST with the token in `.env.embed`, and loads each company's policies and product embeddings into that company's database.

## Files changed in step 8, and why

Copied from step 7 with the step number changed and new resources (D1 `learn-mcp-step-08-auth`, KV `learn-mcp-step-08-settings`, Neon branches `step-08` and `step-08-dev` in both projects, two Hyperdrive configs). Then:

**Database**

| File | Purpose |
| --- | --- |
| `db/migrations/0011_policy_search.sql` | Turns on pgvector (in its own `extensions` schema, because step 6 revoked `EXECUTE` on public functions). Creates `policy_documents` and `policy_passages` with the company in every key and a `vector(1024)` column. Adds `description`, `description_embedding` and `description_model` to `products`, with one sentence for each sample product. Forces row-level security with `USING` and `WITH CHECK` on the new tables. |
| `db/migrations/0012_vector_indexes.sql` | HNSW indexes (`vector_cosine_ops`) on the passage and product embeddings, added while the tables are small. |
| `db/seed/copy-demo-company.sql` | The seed also copies the product descriptions. |

**Server code**

| File | Purpose |
| --- | --- |
| `src/embeddings/vectors.ts` | Pure helpers with no imports: the 1,024 check, the deterministic test embedder, cosine similarity, the thresholds and the cite-or-abstain rule. Shared by the Worker, the scripts and the eval. |
| `src/embeddings/embed.ts` | `embed()` through the `AI` binding (bge-m3), or the test embedder when `EMBEDDINGS=test`. |
| `src/policy/split.ts` | Splits a Markdown policy into one passage per numbered rule, with the line it starts on, and enforces the size limits. |
| `src/policy/search.ts` | The search SQL, and policy and product search for one company. Turns on pgvector's iterative scan so the index honours the company filter. |
| `src/policy/documents.ts` | Replaces one document and its rules in one transaction. |
| `src/tools/search.ts` | The `search_sales_policy` and `find_products` tools (read-only). |
| `src/tools/add-policy-document.ts` | The `add_policy_document` tool (admins only; destructive, because it replaces, and idempotent). |
| `src/server.ts` | Registers the three new tools. |
| `wrangler.jsonc` | The `AI` binding and `EMBEDDINGS = "bge-m3"`. |

**Policies and scripts**

| File | Purpose |
| --- | --- |
| `policies/standard/*.md`, `policies/enterprise/*.md` | Discounts, returns and credit terms for two companies (10% vs 15% without approval, 5% vs 8% for a new customer). |
| `scripts/embed.ts` (`npm run embed`) | Splits, embeds and loads policies and product descriptions per company. |
| `scripts/eval-retrieval.ts` (`npm run eval:retrieval`, `:ci`) | The retrieval eval, with a threshold sweep. `--check` fails if a number drops below `evals/baseline.json`. |
| `scripts/compare-product-search.ts` (`npm run compare:products`) | Search by words vs by meaning vs hybrid, on product-code questions. |
| `scripts/explain-search.ts` (`npm run explain:search`) | EXPLAIN of the real search, and the 20,000-passage index test (rolled back). |
| `evals/retrieval.json`, `evals/product-codes.json`, `evals/baseline.json` | The question sets and the recorded scores. |
| `env.embed.example` | The template for `.env.embed` (git-ignored): the account ID and `WORKERS_AI_API_TOKEN`, named so Wrangler never picks it up. |
| `package.json` | New scripts: `embed`, `eval:retrieval`, `eval:retrieval:ci`, `compare:products`, `explain:search`, `test:quick` (about 5 minutes) and `test:isolation`. |

**Tests** (235 passing)

| File | What it proves |
| --- | --- |
| `test/embeddings.test.ts` | The 1,024 check, the test embedder, the splitter, and that the database refuses a wrong-size vector. |
| `test/policy-search.test.ts` | Cites the right line, abstains off-topic, explains an empty company. Two companies in the same shared database with identical vectors never see each other's rules or products. |
| `test/add-policy-document.test.ts` | Add, replace (old rules gone), resend unchanged, member refused, too-large and badly formatted documents refused, another company's document with the same ID kept separate. |
| `test/data-matrix.test.ts`, `test/tenancy/*` | The isolation suites now call the three new tools as the other company, in both directions, shared and dedicated. |
| `test/query-org-filter.test.ts` | Every new SELECT also filters by `org_id`. |
| `vitest.config.ts` | `remoteBindings: false` and `EMBEDDINGS=test`, so tests need no network and no Cloudflare login. |

**Docs:** `RETRIEVAL.md` (the plan, results, index and cost), `TRY-IT.md` (setup and prompts for Claude and ChatGPT), and this file.

**CI:** `.github/workflows/step-08-retrieval.yml` runs `npm run eval:retrieval:ci` on pushes that touch step 8. It needs no secrets.

## What I do by hand

- `.env.embed` holds my Workers AI token (an account token, `cfat_…`). It never goes in git or chat.
- After signing up in production: `npm run tenant:set-tier:production` for the dedicated company, `npm run seed:my-company:production`, then `npm run embed:production -- <alice-company-id>=standard <bob-company-id>=enterprise`.
- Before committing: `npm test` (about 15 minutes) or at least `npm run test:quick` plus `npm run test:isolation`.

## Reflection

- **What I learned:** _in my own words_
- **What was hard and how I got past it:** _in my own words_
- **What I will learn next on my own:** _in my own words_
