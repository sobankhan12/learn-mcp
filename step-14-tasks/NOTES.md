# Step 14 notes: Long-Running Work with MCP Tasks

Live server: `https://learn-mcp-step-14.soban2.workers.dev/mcp` (deployed 2026-12-21, version 5fcfd7d6).
Route: On my own
Hours: in class 3 · at home 0 · total 3

## What I built and how to run it

Step 14 puts the step 13 sales report behind the **MCP Tasks extension** (`io.modelcontextprotocol/tasks`, spec 2026-07-28). The Workflow still does the work; Tasks is how a client follows it.

- `generate_sales_report` (new) starts a report for one year, or up to three with `last_year`. A client that declares Tasks on the request gets a **task handle** at once. Its `taskId` is the report ID, which is also the Workflow instance ID. Any other client gets a plain answer with the `report_id`.
- `tasks/get` rebuilds the task from the `sales_reports` row and the Workflow instance's status, so any copy of the Worker can answer it. `tasks/update` answers a confirmation, and `tasks/cancel` stops a report.
- `cancel_sales_report` (new) does the same as `tasks/cancel`, for clients without Tasks (ChatGPT).
- The step 13 tools (`start_sales_report`, `get_report_status`, `approve_report`) still work, and they read the same rows.
- The **TaskStatus widget** (`widgets/task-status/`) is shown by `generate_sales_report` and `get_report_status`. While the report builds it shows a progress bar, then the finished report: totals, best month, a column per month, and the top products and customers. For a long report it shows a confirmation card first.

How a report maps to a task:

| Report row | Task status | What the client sees |
| --- | --- | --- |
| `running` | `working` | `statusMessage` from the real step: "Reading orders: 1 of 2 pages read." |
| `needs_confirmation` | `input_required` | an `elicitation/create` form in form mode: months, orders, pages, and a yes or no |
| `awaiting_approval`, `published` | `completed` | the result: get_report_status's answer plus the whole saved report |
| `failed` or `refused` before it was built | `failed` | the reason in words, as the error |
| `refused` or `expired` after it was built | stays `completed` | the result shows how the approval ended |
| `cancelled` | `cancelled` | who cancelled it, or why |

Run it:

```powershell
npm install
npm run dev
npm test
npm run deploy
```

Database: migrations `0017_report_tasks.sql` (`last_year`, `planned_orders`, the statuses `needs_confirmation` and `cancelled`, and the one-running-report rule widened) and `0018_report_tasks_grant.sql` (`stockroom_app` may update `planned_orders`). Both are applied to the dev and production branches, shared and enterprise.

The plan and the lifecycle are in `TASKS.md`. The client test plan is in `TRY-IT.md`.

## Setup: copying step 13

Step 14 started as a copy of step 13 ("Copying a step" in AGENTS.md). `learn-mcp-step-13` became `learn-mcp-step-14` everywhere. `compatibilityDate` stays `2026-12-15`, because the local workerd accepts dates only up to that day.

| Resource | Name |
| --- | --- |
| D1 (auth only) | `learn-mcp-step-14-auth` |
| Workers KV | `learn-mcp-step-14-settings` |
| Queues | `learn-mcp-step-14-order-imports` and `-dlq` |
| Neon, shared | a **new project**, `learn-mcp-step-14`, with branches `step-14` and `step-14-dev` |
| Neon, enterprise demo | branches `step-14` and `step-14-dev` in `learn-mcp-step-12-enterprise` |
| Hyperdrive | `learn-mcp-step-14-neon` and `learn-mcp-step-14-enterprise-demo`, caching off |
| Workflow | `learn-mcp-step-14-sales-report` |

Why a new Neon project: the old shared project had reached the free plan's 10 branches, and every test run needs one more temporary branch. Steps 14 to 17 go in the new project, and step 18 starts another.

## My decisions

- **The task ID is the Workflow instance ID.** Nothing about a task is kept in memory or in a separate store. Every tasks/* call reads the report row and the run's status, so a different copy of the Worker gives the same answer.
- **The task completes when the report is saved, not when it is published.** Approving is another person's decision, possibly days later, and only the client holding the task could answer an input request.
- **No task for a client that didn't ask for one.** The spec forbids it, and a refusal would leave ChatGPT with no report at all, so a client without Tasks gets the plain answer.
- **Confirming a long report.** More than 12 months stops after the orders are counted. The Workflow waits with `step.waitForEvent("size-confirmed")` for up to 1 day. The form is only sent to a client that declares form elicitation. Every other client gets the two-call fallback, `confirm_large: true`, and in a host with widgets a confirmation card whose **Run this report** button is the user's yes.
- **Cancelling marks the row first, then terminates the run.** From the moment the row says `cancelled`, no step can save or publish. A report that is already built is left alone.
- **A failed report is a `failed` task**, with a safe reason, never a raw database error. I first used `completed` with `isError`, then changed it after the practice questions.
- **The SDK has no Tasks extension yet.** The `agents` package still pins MCP SDK 2.4.0. I registered the tasks/* handlers myself with `setRequestHandler`, following the names in SDK 2.6.0's Tasks extension so the code is easy to swap later.

## Tenant isolation

- Every tasks/* call looks the report up in the caller's company only (`forTenant`, row-level security). Then `tasks/get` and `tasks/update` accept only the user who started it, and `tasks/cancel` accepts that user or an admin of the same company.
- Another company's task ID, a colleague's, an expired one and a made-up one all get the same `-32602` "Task not found". The answer never says whether the task exists.
- tasks/* from a client that didn't declare the extension get `-32021`.
- Tests: `test/report-task.test.ts` (another company and a colleague refused by `tasks/get`, `tasks/update`, `tasks/cancel` and `cancel_sales_report`, with the report unchanged), `test/data-matrix.test.ts` (B's `tasks/get`, `tasks/cancel` and `tasks/update` on A's report are not found, and A's row stays `running`), and `test/tenancy/cross-tenant.test.ts` (`generate_sales_report` and `cancel_sales_report`).

## Authority at run time

- `tasks/update` re-reads the caller's membership for that request, so a removed user can't answer at all (HTTP 403).
- When an answer reaches the Workflow, the `apply-confirmation` step checks again that it came from the starter and that the starter is still a member (`resolveWorkTenant`). A starter removed while the task waited gets the report **cancelled**: "The person who asked for this report was removed from the company while it waited for confirmation, so it was cancelled."
- Test: "is cancelled, with the reason, when the starter was removed while it waited" in `test/report-task.test.ts`.
- Declining, or no answer within a day, also cancels, with the reason.

## Trying it in Claude and ChatGPT

Users: Alice (`alice14@gmail.com`, shared tier) in Claude, and Bob (`bob14@gmail.com`, dedicated tier) in ChatGPT, both verified and seeded with the demo sales (234 orders: 21 in 2025 and 213 in 2026) and their policies.

- **2026 report:** in both clients the TaskStatus widget showed the finished report, **Awaiting approval**, with Rs 6,039,155 from 213 orders, 6,077 units and June 2026 the best month (`claude.png`, `chatgpt.png`).
- **2025 to 2026 (24 months):** both clients took the plain two-call path, not a task form (`claude2.png`, `chatgpt2.png`). After the confirmation card was added, the report was built, approved and published: Rs 6,571,955 from 234 orders, with 24 month columns (`claude3.png`, `chatgpt3.png`).
- **Client support for Tasks:** neither client asked through a task in my tests, so both used the fallback. Support status from the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) on 2026-12-21: _fill in for Claude and ChatGPT_.

## Tests

- New: `test/report-task.test.ts` (task handle and tasks/get, refusals, `-32021`, the plain path, confirmation by form and `tasks/update`, decline, removed starter, cancel by starter and by admin, `cancel_sales_report`, the two-call fallback) and `test/report-task-states.test.ts` (failed, refused and expired mapping).
- Updated: `test/widgets.test.ts` (the TaskStatus tools, the confirmation card's data), `test/data-matrix.test.ts`, `test/tenancy/cross-tenant.test.ts`, `test/query-org-filter.test.ts` (the multi-year queries), and `test/write-limit.test.ts` (14 write tools; it also counts tools registered with `registerAppTool`).
- Full run: `npm test` on 2026-12-21: 390 of 392 passed. Two failed on time, not on answers: the data matrix sweep took longer than its 6 minutes against a slow Neon (it passed on its own in 5 minutes 21 seconds; its limit is now 10 minutes), and the write-limit test, whose 20 writes took more than a minute.

## Practice

Practice: 1 B, 2 D, 3 C, 4 B, 5 C, 6 C, 7 D, 8 D, 9 D, 10 A, 11 D, 12 D, 13 C, 14 B, 15 D

## Reflection

_Draft: read it, change anything that isn't how you see it, and remove this line before you commit._

- **What I learned:** A task is the client's view of long work, not the work itself. My Workflow still builds the report, and the task ID is just its instance ID, so any copy of the server can answer `tasks/get` from the database and the run. I also learned two security rules I got wrong in the practice questions: a task from another company must get exactly the same "not found" as a task that doesn't exist, and ownership is checked on every task call, even between teammates in the same company.
- **What was hard, and how I got past it:** Making the long-report confirmation work in both clients. Neither Claude nor ChatGPT asked through a task in my tests, so in Claude the question came out as plain text, with instructions meant for the model. Comparing the two screenshots showed me why, and returning the size as data with a confirmation card in the widget made it clear in both. Seeing a cancelled task still able to publish, in the practice questions, also made me check that my cancel really terminates the run, and a test proves it.
- **What I will learn next on my own:** How a client finds out a task has finished without polling, through Events (step 15), and how to read the client support matrix so I know which path each client will take before I test.
