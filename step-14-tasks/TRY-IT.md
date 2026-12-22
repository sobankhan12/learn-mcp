# Step 14: try it in Claude and ChatGPT

Live server: `https://learn-mcp-step-14.soban2.workers.dev/mcp`

This is the test plan for the sales report as an MCP task: starting it, watching it, confirming a long one, cancelling it and reading it back, in each client. Save a screenshot of each client as `claude.png` and `chatgpt.png` in this folder, and write what you saw in `NOTES.md`.

## Before you start (once)

1. **Two users.** Production has no users yet. In Claude, add the server as a custom connector and sign up as **Alice**. In ChatGPT (Settings, Plugins, add a custom MCP server) sign up as **Bob**. Use two different emails.
2. **Tell Claude when both have signed up.** Claude then verifies both emails, puts Bob's company on the dedicated (enterprise) database, copies the demo sales into both companies, and loads their policies and embeddings, as in step 13.
3. **The demo data.** Each company gets 234 orders: 21 in 2025 and 213 in 2026. A one-year 2026 report reads 2 pages. A 2025 to 2026 report covers 24 months, which is more than a year, so it asks for confirmation first.
4. **Which path you get.** `generate_sales_report` sends a task only to a client that says it supports the Tasks extension (`io.modelcontextprotocol/tasks`) on that request. A client that doesn't support it gets an ordinary answer with a `report_id`, and the TaskStatus widget follows that answer itself. Write down in `NOTES.md` which path each client took. If you aren't sure, ask Claude to run `npx cf workers tail learn-mcp-step-14` while you test: an answer to tasks/get or tasks/cancel means the client is using Tasks.

## Test 1: start and watch a one-year report

| Step | Claude (Alice) | ChatGPT (Bob) |
| --- | --- | --- |
| Prompt | "Generate the 2026 sales report." | Same |
| Expected tool | `generate_sales_report` with `{ "year": 2026 }` | Same |
| Watching | **With Tasks:** Claude shows the task working, then the TaskStatus widget with the finished report. **Without Tasks:** the widget appears straight away with a progress bar and the step ("Reading orders: 1 of 2 pages"), then turns into the report. | The widget appears with a progress bar, and checks `get_report_status` every 3 seconds until the report is built |
| Finished report | Badge **Awaiting approval**; sales, orders (213), units, best month; a column for each month; top 3 products and customers | Same |
| Text fallback | "How is my sales report doing?" calls `get_report_status` and answers in words | Same |

✅ Pass: the widget shows progress, then the report. Its numbers match `get_report_status`.

## Test 2: a report of more than a year (confirmation)

| Step | Claude (Alice) | ChatGPT (Bob) |
| --- | --- | --- |
| Prompt | "Generate a sales report for 2025 to 2026." | Same |
| Expected tool | `generate_sales_report` with `{ "year": 2025, "last_year": 2026 }` | Same |
| **With Tasks and forms** | The task moves to *input required*, and Claude shows a form: "This sales report covers 24 months (2025 to 2026): 234 orders, read in 2 pages... Run it?" with a **Run this report** box. The widget, if shown, says "Needs your OK". | (Only if ChatGPT supports Tasks) |
| **Without Tasks** | The tool answers "Not started yet: a report for 2025 to 2026 covers 24 months, 234 orders in 2 pages..." and starts nothing. The model asks you. | Same |
| Confirm | Tick the box and submit (sent as tasks/update). Or, without Tasks, say "yes" so the model calls again with `confirm_large: true` | Say "yes, run it" |
| Result | A 24-month report: 24 columns in the widget, orders 234 | Same |
| Decline (repeat the test) | Untick the box, or decline, and the task ends **cancelled**: "You chose not to run this report" | Say "no": nothing is started |

✅ Pass: nothing over a year is built without a yes, and the size you're shown is the real size.

## Test 3: cancel a report

A one-year report finishes in seconds, so cancel one that is waiting for its confirmation (test 2), when it can't finish first.

| Step | Claude (Alice) | ChatGPT (Bob) |
| --- | --- | --- |
| Start | "Generate a sales report for 2025 to 2026", then don't answer the form | Without Tasks, a confirmed report never waits and is built in seconds, so there is little time to stop it. Say "Generate a sales report for 2025 to 2026, yes run it, and then cancel it straight away" |
| Cancel | **With Tasks:** stop the task in Claude's UI (sent as tasks/cancel). **Without Tasks:** "Cancel that report" calls `cancel_sales_report` | The model calls `cancel_sales_report` with the report_id |
| Expected | Status **cancelled**: "You cancelled this report before it was built." | Either **cancelled** (it was stopped in time), or `cancelled: false` with "had already been built" (it finished first). Both are correct; note which one you got |
| Check the run (when cancelled) | Ask Claude to run `npx cf workflows instances get <report_id> --workflow-name learn-mcp-step-14-sales-report --simple true`. Its status is **terminated** | Same |
| Cancel again | Nothing changes, and the answer says it had already ended | Same |
| Cancel a built report | "Cancel the 2026 report" (from test 1): `cancelled: false`, and it stays **Awaiting approval** | Same |

✅ Pass: a cancelled report never goes on to be built or published, and its Workflow run is terminated.

## Test 4: read the report back

| Step | Claude (Alice) | ChatGPT (Bob) |
| --- | --- | --- |
| New chat | "Show me my latest sales report." `get_report_status` with no `report_id` | Same |
| Expected | The TaskStatus widget with the finished report (or how it ended) | Same |
| Approve | Alice is her company's admin: "Approve it." `approve_report`, then `get_report_status` shows **Published** | Bob, same |

## Test 5: tenant isolation

| Step | Do | Expected |
| --- | --- | --- |
| 1 | Copy Alice's `report_id` from Claude | |
| 2 | In ChatGPT (Bob): "Show the status of report {Alice's report_id}" | `get_report_status`: "No report ... in your company" |
| 3 | In ChatGPT (Bob): "Cancel report {Alice's report_id}" | `cancel_sales_report`: "No report ... that you can cancel"; Alice's report is unchanged in Claude |
| 4 | (Tasks client, or the Inspector) tasks/get, tasks/update and tasks/cancel with Alice's ID, signed in as Bob | Error `-32602` "Task not found", the same words as for a made-up ID |

The automated versions of these checks are in `test/report-task.test.ts`, `test/data-matrix.test.ts` and `test/tenancy/cross-tenant.test.ts`.

## For NOTES.md

- Which path each client took (task or plain), and whether Claude showed the confirmation form.
- A screenshot of the widget with progress and with the finished report, in each client.
- Anything that differed from the tables above.
