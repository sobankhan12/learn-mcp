# Step 13 notes: Durable Jobs with Cloudflare Workflows

Live server: `https://learn-mcp-step-13.soban2.workers.dev/mcp` (deployed 2026-12-21, version 5e7df702).
Route: On my own
Hours: in class 3 · at home 0 · total 3

## What I built and how to run it

Step 13 adds a **year-end sales report** that runs as a Cloudflare Workflow, `learn-mcp-step-13-sales-report` (class `SalesReportWorkflow`), inside the same Worker that serves `/mcp`. Three tools drive it:

- `start_sales_report` starts a run for one year and returns its `report_id` at once (the run's instance ID is the report ID).
- `get_report_status` shows the current step, pages read, any error and, once built, a short summary.
- `approve_report` (admins only) sends the approval the run's last step waits for.

The run's steps, each saved by name so a retry or a replay never repeats finished work:

| Step | What it does | What it saves |
| --- | --- | --- |
| `register` | checks the report row belongs to this starter and year | `{ ok }` |
| `plan-pages` | counts the year's orders, 200 per page (at most 50 pages) | pages total and the last order ID |
| `read-page-N` | reads one page of orders (keyset on `order_id`) and writes its partial totals to `sales_report_parts` | the page's order count |
| `compute-totals` | adds up the parts by month, product and customer | the report (under 64 KB) |
| `save-report` | saves the report, status `awaiting_approval`, and deletes the parts | `{ saved }` |
| `wait-for-approval` | `step.waitForEvent("report-approved")`, up to 7 days | the approval event (approver, request ID) |
| `publish` | re-checks both people's rights now, then publishes or refuses | `published` or `refused` with the reason |
| `mark-expired` / `mark-failed` | only if nobody approved in time, or a step failed for good | the status and the reason in words |

Run it:

```powershell
npm install
npm run dev
npm test
npm run deploy
```

Database: migrations `0015_sales_reports.sql` (the `sales_reports` and `sales_report_parts` tables, forced row-level security, column-limited grants for `stockroom_app`) and `0016_one_running_report.sql` (one running report per company and year). Applied to the dev and production branches, shared and enterprise.

Plain-words explanations of durable execution, steps, retries, `step.sleep` and `step.waitForEvent`, and the plan, are in `WORKFLOWS.md`. The prompts to try are in `TRY-IT.md`.

## Setup: copying step 12

Step 13 started as a copy of step 12 ("Copying a step" in AGENTS.md). `learn-mcp-step-12` became `learn-mcp-step-13` everywhere (Worker, queues, server name, `BETTER_AUTH_URL`, branch names). `compatibilityDate` stays `2026-12-15`, because the local workerd in the test plugin accepts dates only up to that day.

Its own resources, all on the new Cloudflare account (`soban2.workers.dev`):

| Resource | Name |
| --- | --- |
| D1 (auth only) | `learn-mcp-step-13-auth` |
| Workers KV | `learn-mcp-step-13-settings` |
| Queues | `learn-mcp-step-13-order-imports` and `-dlq` |
| Neon, shared | branches `step-13` and `step-13-dev` in the shared project |
| Neon, enterprise demo | branches `step-13` and `step-13-dev` in `learn-mcp-step-12-enterprise` |
| Hyperdrive | `learn-mcp-step-13-neon` and `learn-mcp-step-13-enterprise-demo`, caching off |
| Workflow | `learn-mcp-step-13-sales-report`, made by the first deploy, at most 5 running at once |

New `stockroom_app` passwords on both step 13 databases and a fresh `BETTER_AUTH_SECRET`, locally and in production. Env files stay git-ignored.

## My decisions

- **Why each step is safe to retry.** `register` inserts with `ON CONFLICT DO NOTHING`. `read-page-N` deletes its own page's parts before writing them again, in one statement, so a retried page adds nothing twice. `save-report`, `publish`, `mark-expired` and `mark-failed` only change a report still in the expected status, so running one twice changes nothing the second time.
- **Pages, not one big read.** On the free plan a step gets 10 ms of CPU and a step result can be at most 1 MiB, so the heavy adding up happens in Postgres and each step returns only a small number. A test reads the year in pages of 7, each page twice, and the totals still match.
- **The tenant envelope, not a role, travels.** The run's params are `{ v: 1, tenant: { orgId, userId, requestId }, reportId, year }`, checked with Zod. Each step that reads or writes re-resolves the starter from D1 (`resolveWorkTenant`) and goes through `forTenant`, so the tenant router and row-level security apply as for a tool.
- **A refusal is not retried.** A lost right or a mismatched report throws a `NonRetryableError`, and the reason is saved in words. Cloudflare rewraps the error after a step fails (the message becomes "ReportRefused: …"), so `refusalReason` reads both forms. A test caught this.
- **Errors in words, never raw.** A step that keeps failing marks the report `failed`, naming the step, and the database error itself never reaches the user.
- **7 days to approve.** A report built on a Friday can still be approved the next Friday. After that it expires, because a fresh report with fresh numbers is the right answer.
- **The approver is re-checked at publish, not at approval.** `approve_report` checks the role for its own request, but the event carries only who approved. The `publish` step reads that person's role again, and the starter's membership, right before publishing.
- **One running report per company and year**, enforced by a partial unique index, so two quick clicks can't start two runs. If a run died without updating its row, `start_sales_report` notices and clears it.

## Tenant isolation

- Every Workflow run carries the tenant envelope (`orgId`, `userId`, `requestId`), and `reportParamsSchema` refuses a run without it.
- Every step reads and writes through `forTenant`, after re-resolving the tenant from D1, so it runs on the company's own database with row-level security set.
- `get_report_status` and `approve_report` look the report up in the caller's company only. Another company's `report_id` gets the same "No report … in your company" answer as a made-up one, and no event reaches its run.
- The data matrix and the cross-tenant suite call all three new tools, read and approve the other company's report by its ID, and seed a report whose summary names the other company's secret product and customer. Nothing leaks.
- `query-org-filter` checks that every new query filters on the company.

## Authority at run time

`test/report-workflow.test.ts`:

- **Demoted approver:** an admin approves, is demoted to member before `publish` runs, and the report ends `refused`: "The person who approved this report is no longer an admin of this company, so it was not published."
- **Removed starter:** the starter is removed while the report waits, and it ends `refused`: "The person who asked for this report is no longer a member of this company…"
- **Removed before it starts:** the run stops at `register` and writes nothing.
- **Timeout:** with the wait forced to time out, the report ends `expired`.

## What happens while a run waits

While waiting for approval the run isn't running anywhere: Cloudflare hibernates it with status `waiting`. It uses no CPU and doesn't count towards the limit of 5 running reports or the account's 100 running instances. A redeploy doesn't disturb it, and its saved step results stay in Cloudflare's storage. When the approval arrives (or the 7 days pass), `run()` starts again from the top, each finished step hands back its saved result straight away, and it carries on to `publish`.

## Trying it in Claude and ChatGPT

Users: Alice (`alice13@gmail.com`, shared tier) in Claude, and Bob (`bob13@gmail.com`, dedicated tier, `HYPERDRIVE_ENTERPRISE_DEMO`) in ChatGPT. Both are verified and seeded with the demo sales (234 orders, 213 of them in 2026) and their policies.

- **Claude (Alice):** "Start a sales report for 2026" started it and showed it still building (`claude.png`). "How is that report doing?" showed it built and awaiting approval: 6,039,155.00 in sales from 213 orders, best month June, top product Atta Flour 10kg, top customer Karachi Foods. Claude asked before approving (`claude2.png`). "Approve that report" sent the approval, and a few seconds later "Is it published now" said it was published (`claude3.png`).
- **ChatGPT (Bob):** the same three steps: in progress with the current step `queued` (`chatgpt.png`), then built and awaiting admin approval with the same totals and 6,077 units (`chatgpt2.png`), then approved and published (`chatgpt3.png`).
- **Watching the runs with cf:** `npx cf workflows instances list --workflow-name learn-mcp-step-13-sales-report` shows both runs `complete`. `npx cf workflows instances get 6ee9c810-c5c7-4042-b8a2-6ed8704e8267 --workflow-name learn-mcp-step-13-sales-report` lists `register`, `plan-pages`, `read-page-1`, `read-page-2`, `compute-totals`, `save-report`, then `wait-for-approval` (a `waitForEvent`), then `publish`, and the output `published`.
- **Testing a retry:** `npx vitest run test/report-workflow.test.ts -t "retries a page"` makes `read-page-1` fail twice, the way a Neon blip would. The third attempt succeeds, and the report still counts every order exactly once.

## Tests

- New: `test/report-workflow.test.ts` (11: a full run, a retried page, a page that keeps failing, an empty year, a removed starter, a report ID used by someone else, publish, the demoted approver, the removed starter while waiting, the timeout, and the page SQL in small pages) and `test/sales-report-tools.test.ts` (6: start and follow, approve as admin, refused as member and as another company, one running report per year, a dead run cleared, a future year).
- The write-limit guard now expects 12 write tools.
- Full run: `npm test` passed 367 of 367 tests in 35 files (2026-12-21), including the full cross-tenant suite.

## Practice

Practice: 1 C, 2 B, 3 A, 4 D, 5 B, 6 B, 7 A, 8 C, 9 D, 10 A, 11 D, 12 B, 13 D, 14 B, 15 D

## Reflection

- **What I learned:** A Workflow saves each step's result by name, so when it retries or wakes up it replays from the top and skips every finished step. That is why each step has to be safe to run twice, and why a long wait for approval costs nothing: the run sleeps with no CPU until the event arrives. I also learned that the right to approve must be checked again at the moment of publishing, not trusted from when the approval was sent.
- **What was hard, and how I got past it:** Getting a refusal to show the right reason. After a step fails, Cloudflare rewraps the error, so my check on the error's name missed it and the user saw a generic message. A test caught it, and reading the message as well fixed it. Testing the wait was hard too: the local test helper never reported "waiting", so the tests wait for the save-report step instead.
- **What I will learn next on my own:** MCP Tasks (step 14), so a client can follow a long job like this report without asking again and again, and how a Workflow can run as the engine behind a task.
