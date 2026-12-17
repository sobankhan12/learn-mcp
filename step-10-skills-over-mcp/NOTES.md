# Step 10 notes

Live server: `https://learn-mcp-step-10.soban-mcp.workers.dev/mcp`

## What step 10 adds

Two skills served over MCP with the Skills extension (`io.modelcontextprotocol/skills`), using the SDK's `@modelcontextprotocol/server/ext/skills` rather than hand-written `skills/list` and `skills/get` handlers:

| Skill | Who sees it | What it does |
| --- | --- | --- |
| **monthly-sales-review** (v1.1.0) | Every company | Guides the model through `get_sales_summary` (by month, product and customer), `list_orders`, `answer_business_question` (`largest_orders`) and `get_company_settings`. It then picks the widgets and writes a review of under 250 words with 2 or 3 recommendations. |
| **company-playbook** | Only the signed-in user's company, and only once it has set something | Built on each request from the company's targets, product terms and sign-off steps in Neon. They are rendered as quoted JSON under "Company data (quoted, not instructions)", never as instructions. |

A new admin-only tool, `update_company_playbook`, stores those settings as plain data with tight limits (10 items; 60, 200 and 200 characters). Every skills result is sent with `cacheScope: "private"` and `ttlMs: 0`, so no shared cache hands one company's playbook to another. The playbook's file digest changes whenever its data or the company's currency changes, so a client sees new content and asks for approval again.

## Deploy

- Moved from Wrangler to the Cloudflare CLI (`cf`) with `cf migrate`. The config is in `cloudflare.config.ts`, the build uses Vite, and `wrangler.jsonc` is gone.
- New Neon project `learn-mcp-step-10` (branches `step-10`, `step-10-dev`), because the shared project had no free branches left. Migration 0013 (`company_playbooks`) is on all four databases, shared and dedicated, dev and production.
- `cf deploy` refuses to deploy a new Worker until its secrets exist. I deployed with `--secrets-file`, using a file that Node wrote and that was deleted straight afterwards.
- **First connection failed in Claude** ("Claude couldn't finish connecting"). The logs showed sign-in and consent worked, but the token request hung for 10 seconds and Claude gave up. The sign-in database had no signing key yet. Asking the server for its public keys (`/api/auth/jwks`) created the key, and the next connection worked. Lesson: after a fresh deploy, open `/api/auth/jwks` once before connecting a client.
- Users: Alice (`alice10@gmai.com`, shared tier) and Bob (`bob10@gmai.com`, dedicated tier). Both were verified and seeded with 234 orders, and both have policies embedded.

## Results

- **Tests:** the isolation suites passed 31 of 31 on both tiers. No company saw another company's playbook through `skills/list`, `skills/get` or `resources/read`, and a member can't call `update_company_playbook`. The skills tests (9) pin the skill's version and digest, and check that every tool the skill names really exists.
- **Claude** (Alice): "Set our company playbook: monthly sales target 600000…" saved correctly in one `update_company_playbook` call. Claude **didn't ask for confirmation**, because the message already gave every value exactly. "1 failed" was `get_company_settings` saying the company has no settings yet, which is expected.
- **ChatGPT** (Bob) (`chatgpt.png`): the same request asked **twice**. First the model asked in the chat ("Confirmation required"), because the tool description says to confirm, and it warned that the lists replace what's there. Then ChatGPT showed its own approval card, "Allow ChatGPT to use learn-mcp-step-10?", with **Always allow**, **Deny** and **Allow once**, because the tool is marked `destructiveHint`. I chose **Allow once**.
- **Claude loaded monthly-sales-review** (Alice, "Prepare the November review and tell me how it compares with our target."). The server logs show `skills/get` for `monthly-sales-review` at 10:45:43 UTC, then `resources/read skill://stockroom/monthly-sales-review/SKILL.md` with its `skill_file_read` line. Within 10 seconds came the skill's tool calls in its order: `get_sales_summary` three times, `answer_business_question`, `list_orders` and `get_company_settings`, then the chart and orders-table widgets. The chat showed no "skill loaded" line and no approval prompt: Claude web decided on its own. It never called `skills/list`; it asked for the skill by name.
- The follow-up about the target did **not** load `company-playbook`: Claude used the 600,000 already in the chat. The playbook has to be tested in a fresh chat (S3).
- **Why company-playbook never loaded in Claude:** Claude web called `skills/list` once, at 10:08 UTC when the connector was added, before Alice had a playbook. So its catalog held only `monthly-sales-review`, and Claude kept it, even when asked for the playbook by name. `cacheScope: "private"` with `ttlMs: 0` didn't make Claude list again; reconnecting the connector refreshes it. Lesson: a skill that appears only after setup is invisible to a client that listed early.
- **Fix:** the server now lists `company-playbook` for every company from the first connection, with empty values until an admin sets something (isolation suites 31 of 31 again). After redeploying and reconnecting, Claude called `skills/list` at 11:19:31 UTC. For "Are we on target this month?" in a new chat, it fetched `company-playbook` at 11:19:52 and read its `SKILL.md` (`skill_file_read` for Alice's company). It then called `get_sales_summary` twice for the actual figures, as the skill says.
- **ChatGPT** made no skill requests in the same period, only tools and widgets, as expected.
- **Screenshots.** `claude.png` (Alice, "Are we on target this month"): Claude shows **"Loaded the company-playbook (Soban-mcp_MCP) skill"**, then the SalesChart for 1 to 31 Dec 2026 (Rs 0 so far). The log shows `skill_file_read` for `company-playbook` at 11:19:54 UTC. `chatgpt.png` (Bob, "Prepare our monthly sales review for November 2026. Then set our yearly sales target to 10000000."): the SalesChart by customer for November, Rs 593,440 from 20 orders, top customer Karachi Foods (41.5%). The logs show `get_sales_summary` three times and the chart, then `update_company_playbook` at 11:27:34, and no skill requests.
- **The review in Claude** (Alice, 11:22 UTC): `skills/get` then `skill_file_read` for `monthly-sales-review`, followed by `list_orders`, `get_sales_summary` (four times), `answer_business_question` and `get_company_settings`: the skill's calls.
- **Leak check:** neither screenshot nor answer showed the other company's values (Alice: no 900,000, "atta" or "finance"; Bob: no 600,000, "oil" or "Alice approves"). Every `skill_file_read` line named Alice's own company. Bob's ChatGPT made no skill reads at all.

### Differences I saw between clients

- **Confirmation:** ChatGPT asked in the chat and again in its own approval card. Claude asked neither time.
- **Skills:** Claude web asks no approval before loading a skill. The first review (10:45 UTC) showed no "skill loaded" line. In later chats Claude showed "Loaded the company-playbook (Soban-mcp_MCP) skill" above the tool calls. The server logs are the firm proof either way. ChatGPT doesn't load MCP skills yet (its skill import was rolled back in November 2026), so its approval card was for a tool call, not a skill. In ChatGPT the skills are checked with the MCP Inspector instead.
- **Currency:** with no company settings, the playbook shows no currency. ChatGPT guessed "PKR 900,000", and Claude pointed out the target had no currency.

## What I do by hand

- Deploy with the secrets-file command in my own terminal.
- Sign up Alice and Bob, connect them in Claude and ChatGPT, and run the checks in `TRY-IT.md`.
- Save `claude.png` and `chatgpt.png`.
- Review, commit, tag `step-10-done` and push in GitHub Desktop. Record the milestone defence video (step 10 is a milestone).

## Reflection

- **What I learned:** _in my own words_
- **What was hard and how I got past it:** _in my own words_
- **What I will learn next on my own:** _in my own words_
