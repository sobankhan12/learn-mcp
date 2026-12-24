# Step 13 plan: the generate_sales_report Workflow

This is the plan for step 13's durable job, written before any Workflow code. It follows the [Cloudflare Workflows docs](https://developers.cloudflare.com/workflows/) as read on 2026-12-19 (pages dated 2026-11-30 to 2026-12-15).

## The ideas, in plain words

- **Durable execution.** A normal Worker request does its work in memory, so if the request is cut off or the machine restarts, the work is lost. A Workflow runs a job as a list of named steps, and Cloudflare saves each finished step's result. If anything goes wrong (a crash, a redeploy, a long wait), the job starts `run()` again from the top, but every step that already finished is skipped and its saved result is handed back. The job picks up where it left off instead of starting over.
- **Steps (`step.do(name, fn)`).** A step is one unit of work with a fixed name. The name is the key its result is saved under, so it must never change between runs: no `Date.now()` or random values in names. Names built from earlier step results (`read-page-3`) are fine. A step must return something small and plain (JSON-like, at most 1 MiB), so a database client or a year of raw rows never comes out of a step. Code outside a step can run more than once, so every side effect (a database write, an email) goes inside a step, and variables set outside steps are lost when the job wakes up.
- **Retries.** If a step throws, Cloudflare runs it again later. By default it tries 5 more times, waiting 10 seconds and then twice as long each time, and each attempt has 10 minutes. You can set your own `retries` (limit, delay, backoff) and `timeout` for each step. Throwing `NonRetryableError` (from `cloudflare:workflows`) stops the retries at once, for a failure that won't fix itself, such as a user who was removed. Because a step can run twice, each step must be idempotent: running it again gives the same result and no duplicates.
- **`step.sleep(name, duration)`.** Pauses the job for a time ("1 hour", "3 days", up to 365 days). While it sleeps the instance uses no CPU and doesn't count towards the running-instance limit, and the sleep survives redeploys. It is the durable version of "wait, then carry on", for example to retry an outside API in an hour.
- **`step.waitForEvent(name, { type, timeout })`.** Pauses the job until something outside sends it an event of that type, with `instance.sendEvent({ type, payload })`. The event's payload becomes the step's result. It waits 24 hours by default (1 second to 365 days). If time runs out, the call throws, so the job fails unless the code catches it. An event sent before the job reaches the wait is kept and delivered when it gets there. This is how a job waits for a person, such as a manager's approval.

## What the report does

A user asks for a year's sales report. The server builds it in the background: it reads the year's orders from Neon a page at a time, adds them up by month, product and customer, saves the finished report and waits for an admin to approve it. Once approved, and only if both people still have the right, the report is published.

## Names and bindings

| What | Name |
| --- | --- |
| Workflow class | `SalesReportWorkflow`, in `src/reports/workflow.ts`, exported from `src/index.ts` |
| Workflow (in `cloudflare.config.ts`) | `exports.workflow(...)` named `learn-mcp-step-15-sales-report`, so it never clashes with another step |
| Binding | `SALES_REPORT: bindings.workflow(...)`, used by the tools |
| Instance ID | the report's ID, a UUID made by `start_sales_report` (letters, digits and hyphens, so it fits the ID rules) |
| Params (`event.payload`) | the tenant envelope `{ orgId, userId, requestId }` plus `{ reportId, year }` |
| Event | type `report-approved`, payload `{ approverId, requestId }` |

Cloudflare creates the Workflow on the first deploy, so there is nothing to create by hand.

## The database: migration 0015

`db/migrations/0015_sales_reports.sql`, applied to both shared and dedicated databases like every migration, with row-level security forced on both tables (`USING` and `WITH CHECK` on `app.tenant_id`) and grants for `stockroom_app` only.

- **`sales_reports`**: one row per report. `org_id`, `report_id` (uuid, the instance ID), `started_by`, `year`, `status` (`running`, `awaiting_approval`, `published`, `refused`, `expired`, `failed`), `current_step`, `pages_done`, `pages_total`, `report` (jsonb, the finished totals), `reason` (why it failed, was refused or expired), `approved_by`, `published_at`, `created_at`, `updated_at`. Primary key `(org_id, report_id)`.
- **`sales_report_parts`**: one row per page read, `(org_id, report_id, page_no)` as the primary key and `totals` (jsonb, that page's partial totals). They are deleted once the report is saved.

Why a status row of our own: `instance.status()` says only `running`, `waiting`, `complete`, `errored` and so on, with an error or output. It doesn't say which step is running. So every step updates `current_step` (and `pages_done`) in the same transaction as its own work, which gives the model real progress and keeps the report in Neon, the source of truth.

## The steps

Every step that touches data first re-resolves the tenant from the envelope (`resolveWorkTenant`, which re-checks the starter's membership in D1 and the company's placement) and runs its queries through the tenant router (`forTenant`), exactly like step 12's queue consumer. Nothing in the Workflow keeps a database client between steps.

| # | Step name | What it does | What it saves (its result) | Why a retry is safe |
| --- | --- | --- | --- | --- |
| 1 | `check-starter` | Re-checks that the starter is still a member of the company. If not, throws `NonRetryableError` ("starter is no longer a member") | `{ ok: true }` | Read-only |
| 2 | `plan-pages` | Counts the year's orders (`order_date` in the year) and works out the pages, 200 orders a page, at most 50 pages | `{ orders, pagesTotal }` and writes `pages_total` | Same count each time; the UPDATE sets a value, it doesn't add |
| 3 | `read-page-1`, `read-page-2`, ... | Reads the next 200 orders after the last `order_id` (keyset paging, never OFFSET), with their lines, and adds them up by month, product and customer | Writes the page's partial totals to `sales_report_parts` with `INSERT ... ON CONFLICT (org_id, report_id, page_no) DO UPDATE`, and returns only `{ pageNo, lastOrderId, count }` | The page is chosen by the cursor saved by the previous step, so a retry reads the same orders and overwrites the same row |
| 4 | `compute-totals` | Reads the parts and merges them: total sales and orders, sales by month (12 rows), the top 10 products and the top 10 customers | The small finished report (a few KB) | Read-only; the same parts give the same totals |
| 5 | `save-report` | Writes the report to `sales_reports.report`, sets status `awaiting_approval` and deletes the parts, in one transaction | `{ saved: true }` | An UPDATE of one row by its key, so running it twice leaves the same row; deleting parts that are already gone does nothing |
| 6 | `wait-for-approval` | `step.waitForEvent` for `report-approved`, timeout **7 days** | The event payload `{ approverId, requestId }` | Nothing runs while it waits |
| 7 | `publish` | Re-checks in the database, right now, that the approver is still an **admin** of the company and the starter is still a **member**. If both hold, sets status `published`, `approved_by` and `published_at`. If not, sets status `refused` with a clear reason and stops | `{ published: true }` or `{ refused: reason }` | `UPDATE ... WHERE status = 'awaiting_approval'`, so a second run changes nothing |

If the wait times out, the Workflow catches the error and a `mark-expired` step sets status `expired` ("nobody approved it within 7 days; start a new report"). If any step fails for good, a catch around the whole run calls a `mark-failed` step that records the failed step's name and a plain reason, then rethrows so Cloudflare also shows the instance as `errored`.

**Retry settings.** The database steps use `retries: { limit: 3, delay: "10 seconds", backoff: "exponential" }` and `timeout: "2 minutes"`, enough to ride out a Neon or Hyperdrive blip without hiding a real bug for an hour. `step.sleep` isn't needed in this job; the approval is a wait for an event, not for a time.

**Why the data stays small.** Raw rows never leave a step: each page goes into Neon as partial totals, and steps pass only cursors and counts. That keeps every result well under the 1 MiB step limit and the 100 MB per-instance state limit on the free plan.

## The tools

| Tool | Who | What it does | Annotations |
| --- | --- | --- | --- |
| `start_sales_report` | any member | Input `{ year }` (2000 to this year). Refuses if the company already has a `running` report for that year. Inserts the `sales_reports` row (status `running`), then `env.SALES_REPORT.create({ id: reportId, params })`, and returns `{ report_id, status: "running" }` straight away. If `create` fails, the row is marked `failed` so it never looks stuck | write, not destructive, not idempotent (each call starts a new run); behind the step 11 write limit |
| `get_report_status` | any member of the company | Input `{ report_id? }` (none = my latest). Reads the row through the tenant router, so another company's ID is simply "not found". Returns status, current step, pages done of total, the reason if any, and when finished a short summary (totals, best month, top 3 products and customers). Also reads `instance.status()` so a run that errored before it could write is reported too | read-only, idempotent |
| `approve_report` | **admins only** | Input `{ report_id }`. Checks the report is in the caller's company and `awaiting_approval`, then `instance.sendEvent({ type: "report-approved", payload: { approverId, requestId } })`. The publish step re-checks the role again later | write, not destructive, idempotent (a second approval of the same report changes nothing); behind the write limit |

A run ID is never trusted on its own: every tool looks up the row in the caller's company before it touches the instance, so a guessed ID from another company gets "not found".

## Tests to add

- The Workflow with Cloudflare's Vitest plugin Workflow helpers (`introspectWorkflowInstance`): a full run to `awaiting_approval`, then approval to `published`.
- A failed page step that is retried and still saves one copy of each part.
- **Authority at run time:** demote the approver (and, separately, remove the starter) between approval and publish, and the report ends `refused`, not published.
- Cross-tenant: `get_report_status` and `approve_report` with another company's report ID get "not found", added to the isolation suites and the data matrix.
- The write-limit source guard now expects 11 write tools.

## Free-plan limits to watch

- 10 ms of CPU per step on Workers Free (waiting on Neon doesn't count, only the work in JavaScript), so pages are kept to 200 orders and the merge happens once.
- 50 subrequests per instance request on the free plan, so each step makes only the few queries it needs.
- 3,000 steps a day on the free plan: one report of a year with 234 orders is about 8 steps.
- Finished instances are kept 3 days; the report itself lives in Neon, so nothing is lost when an instance is cleaned up.
