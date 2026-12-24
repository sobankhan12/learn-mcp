# Step 14 plan: the sales report as an MCP task

This plan exposes step 13's `SalesReportWorkflow` through the MCP Tasks extension (`io.modelcontextprotocol/tasks`). It was written before any code (prompt 2). Prompts 3 to 6 build it.

## Sources

- [MCP Tasks overview](https://modelcontextprotocol.io/extensions/tasks/overview)
- The normative spec, version 2026-07-28 (Stable): [ext-tasks `specification/2026-07-28/tasks.md`](https://github.com/modelcontextprotocol/ext-tasks/blob/main/specification/2026-07-28/tasks.md) and [`schema/2026-07-28/schema.ts`](https://github.com/modelcontextprotocol/ext-tasks/blob/main/schema/2026-07-28/schema.ts)
- [Extensions client support matrix](https://modelcontextprotocol.io/extensions/client-matrix): on 2026-12-21 the Tasks column was blank for Claude (web, Desktop, Code) and ChatGPT. Blank means "not listed", not "not supported". The step README says Anthropic announced general availability in Claude for Pro, Max and Ultra on 2026-11-24, with Team and Enterprise still rolling out. Re-check before testing, and record what you find in NOTES.md.

## The task lifecycle (2026-07-28 spec)

1. **Negotiate.** The server lists `capabilities.extensions["io.modelcontextprotocol/tasks"]: {}` in its `server/discover` result. A client opts in **on every request**, in `params._meta["io.modelcontextprotocol/clientCapabilities"].extensions["io.modelcontextprotocol/tasks"]`. There is no per-tool flag: the server decides, per call, whether a call becomes a task.
2. **Create.** The client sends an ordinary `tools/call`. If the client declared the extension, the server MAY answer with a `CreateTaskResult` instead of a `CallToolResult`: `resultType: "task"`, `taskId`, `status`, `statusMessage?`, `createdAt`, `lastUpdatedAt`, `ttlMs` (or null) and `pollIntervalMs?`. The task must already be readable by `tasks/get` when this answer goes out.
3. **Watch.** The client polls `tasks/get { taskId }`, at `pollIntervalMs` or slower, or subscribes with `subscriptions/listen` to `notifications/tasks` (optional for servers). Each answer is the whole task in its current state.
4. **Answer input (optional).** In `input_required` the task carries `inputRequests`, a map of keys to server-to-client requests (for example `elicitation/create` in form mode). The client answers with `tasks/update { taskId, inputResponses }`, using the same keys, and the task goes back to `working`. A key is never reused.
5. **Finish.** There are three terminal states, and none of them ever changes:
   - `completed` carries `result`, the `CallToolResult` the tool would have returned. A tool error (`isError: true`) is still `completed`.
   - `failed` carries `error`, a JSON-RPC error, plus a `statusMessage` explaining it. It is used only for protocol-level failures.
   - `cancelled` carries nothing.
   There is no `tasks/result` and no `tasks/list`: the result comes inline in `tasks/get`.
6. **Cancel (any time before the end).** `tasks/cancel { taskId }` returns an empty acknowledgement. Cancellation is cooperative, so the task may still finish another way.
7. **Expire.** After `ttlMs` the server MAY fail or forget the task. An unknown or expired ID gets error `-32602`.

Spec rules this plan must keep:
- Never return a task to a client that didn't declare the extension. Such a client gets `-32021` on any `tasks/*` call.
- Check authentication and authorization on every `tasks/*` call.
- Task IDs must be unguessable.
- Tasks have no progress notifications: progress travels in `statusMessage`.
- `inputRequests` get the same trust model as standalone elicitation.

## Mapping onto step 13

### The task handle is the Workflow instance ID

- `generate_sales_report` makes a random UUID (`crypto.randomUUID()`, 122 bits: unguessable, as the spec requires). That one ID is used three ways: as the `report_id` of the `sales_reports` row, as the Workflow instance ID (`SALES_REPORT.create({ id, params })`, already the case in `startReportRun`), and as the `taskId`.
- No task state lives in the Worker or a new store. The task is derived on every `tasks/get` from two durable sources: the `sales_reports` row (company, starter, status, step, pages, report) and the instance's `status()`. Because of that, any copy of the stateless Worker can answer any `tasks/get` (practice question 6).
- The row is written first, then the instance is created, and only then is `CreateTaskResult` returned. That keeps the spec's rule that `tasks/get` must resolve before the handle is handed out. `start_sales_report` already works in this order.

### Ownership check (tenant isolation)

- Every `tasks/get`, `tasks/update` and `tasks/cancel` resolves the caller with the tenant module (company and user from the verified token, membership re-checked) and reads the row **under row-level security**. A task of another company is invisible, so it gets the same `-32602 "Unknown or expired task"` as a made-up ID (practice question 3).
- Inside a company, `tasks/get` and `tasks/update` are for the **starter only**. `tasks/cancel` is for the starter or a company admin (practice question 15). Anyone else gets the same `-32602`.
- No `tasks/list`, because the spec has none.

### Status mapping

| Row `status` (and instance status) | Task `status` | Task extra |
| --- | --- | --- |
| `running`, instance `queued`, `running`, `waiting` or `paused` | `working` | `statusMessage` from `current_step`, `pages_done` and `pages_total`, for example "Reading orders, page 2 of 3" |
| `needs_confirmation` (new, prompt 4) | `input_required` | `inputRequests: { "confirm-size": elicitation/create form }` |
| `awaiting_approval`, `published` | `completed` | `result`: the saved report as a `CallToolResult` (short text summary plus `structuredContent`), with a line saying an admin approves it with `approve_report` |
| `failed` or `refused`, or instance `errored` | `completed` with `isError: true` (business refusals and failed steps, so the model can read why) | the reason in the result. `failed` (JSON-RPC `error`) is kept for internal faults only, as the spec says |
| `cancelled` (new), or instance `terminated` | `cancelled` | none |
| `expired` | `completed`, `isError: true` | "nobody approved it in time" |

Why `completed` comes at `awaiting_approval` and not at `published`: the task is the **starter's** job, building the report. Approval is a **different person's** decision (an admin), made with `approve_report`, possibly days later. An `inputRequest` can only be answered by the client that holds the task. So the task finishes when the report is saved, and the Workflow instance carries on waiting for approval after the task has ended. That's fine, because the task reads the row and the row is `awaiting_approval`.

Other fields:
- `createdAt` and `lastUpdatedAt` come from the row's `created_at` and `updated_at`.
- `ttlMs` is 7 days, the same as the approval wait. After that the task is gone (`-32602`), but the report row stays.
- `pollIntervalMs` is 5,000. A report of a few pages takes seconds to a minute.

### Progress (built)

The Workflow already writes `current_step` and `pages_done` in its steps. Prompt 4 makes each step update them (plan-pages sets `pages_total`, each read-page step adds one), so `statusMessage` shows real stages, not time passed (practice question 9). Nothing is sent as a progress notification, because the spec forbids that for tasks.

### Cancellation (built)

`tasks/cancel` (src/tasks/report-task.ts `cancelReportTask`): the starter, or an admin of the same company, may cancel; anyone else gets "not found". The row is set to `cancelled` FIRST, as the caller, in the caller's company: from that moment no step can save or publish, because every step's write moves only a running report. Then `SALES_REPORT.get(id).terminate()` stops the run. A report that was already built, or ended another way, changes nothing and nothing is terminated: cancellation is cooperative, as the spec says. Cancelling twice is acknowledged and changes nothing.

### input_required (built)

- `generate_sales_report` takes `last_year` (at most two years after `year`), so a report can cover up to 36 months. Migration 0017 adds `last_year`, `planned_orders` and the statuses `needs_confirmation` and `cancelled`; 0018 grants the connector role UPDATE on `planned_orders`.
- A report of more than 12 months stops after plan-pages: `ask-confirmation` sets the row to `needs_confirmation` with the orders it would read, then `step.waitForEvent("size-confirmed", 1 day)`.
- `tasks/get` shows `input_required` with `inputRequests["confirm-size"]`: an `elicitation/create` request in form mode stating the months, orders and pages, with one required boolean `confirm`.
- `tasks/update` runs the same ownership check (same company through `forTenant`, same starter), and protectMcp has re-read the caller's membership for this request. It sends `{ userId, requestId, confirmed }`, with the user ID from the verified token. Answers for other keys, or once the report stopped waiting, are ignored.
- `apply-confirmation` checks again when the answer arrives: the answer is the starter's, and the starter is still a member (`resolveWorkTenant`). Removed: cancelled with "removed from the company while it waited". Declined (or `confirm` not true): cancelled. Confirmed: the report runs on. No answer in a day: cancelled, with the removal reason if that is why.
- The task only asks when the request declares form elicitation. A Tasks client without it, and any client without Tasks, gets the two-call fallback: the first call states the size and starts nothing; the second, with `confirm_large: true`, starts a report that never waits.

### Fallback for clients without Tasks (ChatGPT today)

- `generate_sales_report` is listed for everyone. When the request doesn't declare the extension, it returns an ordinary `CallToolResult` straight away: "Report started (id …). Check it with `get_report_status`." That is graceful degradation, not `-32021`. Returning `-32021` would make the tool useless in ChatGPT.
- `start_sales_report`, `get_report_status` and `approve_report` stay unchanged, and they read the same rows. A report started as a task in Claude can still be checked with `get_report_status`, and the other way round.
- Calling `tasks/get`, `tasks/update` or `tasks/cancel` without the declaration returns `-32021` with `data.requiredCapabilities`, as the spec requires.

## How to wire it into the SDK (main technical risk)

The installed MCP SDK (`@modelcontextprotocol/server` 2.4.0) has **no support for the 2026-07-28 Tasks extension**. Its task types are the older 2025-11-25 core design (`tasks/result`, `tasks/list`, `taskSupport`). Several of its pieces help, though:
- It answers `server/discover` and accepts `capabilities.extensions`, so we can advertise the extension.
- It exposes the request's client capabilities to handlers.
- It has a `MissingRequiredClientCapability` (`-32021`) error.
- `setRequestHandler(method, { params, result }, handler)` registers custom methods.

Plan:
1. Advertise `extensions["io.modelcontextprotocol/tasks"]: {}` in the server's capabilities.
2. Register `tasks/get`, `tasks/update` and `tasks/cancel` with the 3-argument `setRequestHandler` and Zod 4 schemas, on the module-level server that `createMcpHandler` serves. Each handler calls one `src/tasks/` module.
3. The open question is `tools/call` returning a `CreateTaskResult`. The SDK may strip or overwrite `resultType` on tool results. Prompt 3 starts with a small test (a spike) of this.
   - If the SDK lets it through: done.
   - If not: add a thin JSON-RPC layer in `src/index.ts`, after `protectMcp` has verified the token. It answers only a `tools/call` of `generate_sales_report` from a client that declared Tasks, and passes everything else to `createMcpHandler` unchanged.
   Both paths call the same `src/tasks/` code, so only the entry point differs.

Files (planned):
- `src/tasks/protocol.ts`: Zod schemas for `CreateTaskResult`, `Task`, `tasks/*` params, and a `clientSupportsTasks(ctx)` helper.
- `src/tasks/report-task.ts`: `createReportTask`, `getReportTask`, `cancelReportTask` and `answerReportTask`, built on `src/reports/runs.ts` and the row.
- `src/tools/generate-sales-report.ts`: the tool, which returns a task or a plain result.
- Migration 0017: the new statuses.
- Tests in prompt 6:
  - cross-company `tasks/get` and `tasks/cancel` are refused with `-32602`
  - cancel terminates the instance (`introspectWorkflowInstance`)
  - status mapping
  - no task without the declaration, and `-32021`
  - starter removed during `input_required` leads to `cancelled`
  - extend the data-matrix and cross-tenant suites
- Prompt 5: a `TaskStatus` widget that shows `statusMessage` and progress, then the report.

## Open decisions

- **Task completes at `awaiting_approval`** (recommended, as above), or wait for `published`. The second keeps the task open for days and puts another person's decision inside the starter's task.
- **`generate_sales_report` versus `start_sales_report`.** Both start a report. The plan keeps both: the new one is task-aware, the old one is the stable fallback.

## The TaskStatus widget (prompt 5)

`widgets/task-status/`, linked to `generate_sales_report` and `get_report_status` through `_meta.ui.resourceUri`.

- A Tasks client shows the widget with the task's result, so it usually starts with the finished report.
- A client without Tasks passes `{ report_id, year, last_year, status: "running" }`. The widget then calls `get_report_status` through the host (`app.callServerTool`) every 3 seconds, one request at a time, and stops after 10 minutes with a **Check again** button. The call carries the user's own token, so the company and starter checks apply.
- While building: a progress bar from the real step and pages (reading pages fills 10% to 90%), and the step in words. `needs_confirmation` shows a paler bar and the order count.
- Built: totals, best month, a column per month (12 to 36), the top three products and customers, and whether it is awaiting approval or published. `get_report_status`'s summary gained `months` for this.
- Ended (failed, refused, expired, cancelled): the reason, in the danger colour.
- The output schema lives in `src/widgets/payloads.ts` (`reportStatusPayload`), so the tool, tasks/get and the widget share one type.
