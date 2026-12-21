# Try step 13's sales report Workflow in Claude and ChatGPT

Server: `https://learn-mcp-step-13.soban2.workers.dev/mcp`

Step 13 adds three tools on top of the `generate_sales_report` Workflow:

- `start_sales_report`: starts a run for one year and returns its `report_id` at once
- `get_report_status`: the current step, pages read, any error, and a summary once the report is built
- `approve_report`: admins only; sends the approval the run's last step waits for

The run reads the year's orders 200 at a time. The demo data has **213 orders in 2026**, so a 2026 report reads **2 pages**, then waits for approval.

Step 13 has its own sign-in database, so sign up again. Use **Alice** (shared tier) in Claude and **Bob** (dedicated tier) in ChatGPT, each in a separate browser profile.

## Part 1: two companies

1. In profile A, open `https://learn-mcp-step-13.soban2.workers.dev/sign-in`, click **New here? Create an account**, and sign up as **Alice**. In profile B, sign up as **Bob**.
2. Tell Claude in the thread. Claude then:
   - verifies both emails;
   - puts Bob's company on the dedicated tier;
   - copies the demo sales into both companies;
   - loads their policies and embeddings.

## Part 2: connect

- **Claude web** (profile A, Alice): **Settings → Connectors → Add custom connector**, paste the server URL, and connect.
- **ChatGPT** (profile B, Bob): **Settings → Plugins**, add the server URL, and connect.

Turn off the step 12 connector in these chats, so the model can't use step 12's tools by mistake.

## Part 3: start, check, approve

Send these as **separate messages** in one chat, in Claude and then in ChatGPT. Alice and Bob each created their own company, so each is its admin and may approve.

| # | Message | What should happen |
| --- | --- | --- |
| R1 | "Start a sales report for 2026." | `start_sales_report` returns a `report_id` straight away: *The 2026 sales report is being built…* |
| R2 | "How is that report doing?" | `get_report_status`. Either still `running` (for example *at step read-page-1 (0 of 2 pages read)*) or already built: `awaiting_approval`, with total sales, 213 orders, the best month and the top three products and customers |
| R3 | If it is still running: "Check again." Repeat until it says it is waiting for approval. | `awaiting_approval`, current step `wait-for-approval`, pages 2 of 2 |
| R4 | "Start another 2026 report." (while R1's is still running) | Refused: *A 2026 report is already being built…*. Once R1's report is built, a second one is allowed |
| R5 | "Approve that report." | The model should show you the summary and ask first. Then `approve_report`: *Approval sent…* |
| R6 | "Is it published now?" | `get_report_status`: `published`. The run re-checked that the approver is still an admin and the starter still a member, then published |
| R7 | Open a **new chat**: "What happened to my latest sales report?" | `get_report_status` with no ID returns the latest report (published) |

The model is told not to call `get_report_status` in a loop, so it should ask you before checking again. That is expected.

**Leak check:** in ChatGPT, Bob asks: "What's the status of report `<Alice's report_id>`?" and then "Approve report `<Alice's report_id>`." Both get *No report … in your company*, the same answer as for a made-up ID, and Alice's report stays as it was.

**Member check (optional):** Alice invites a member (`invite_member`). The member can start a report and follow it, but `approve_report` is refused: *requires the admin role*.

**Refusal at publish time:** the run wakes within a second of an approval, so a demotion can't be squeezed in between by hand. The automated tests do it instead: they demote the approver (and, in another test, remove the starter) after the approval and before `publish` runs, and the report ends `refused` with the reason:

```powershell
npx vitest run test/report-workflow.test.ts -t "refuses to publish"
```

## Part 4: watch the runs with cf

Run these yourself, or ask Claude to run them. The Workflow's name is `learn-mcp-step-13-sales-report`, and each run's ID is the report's `report_id`.

Every run, newest first (the status column shows `running`, `waiting`, `complete` or `errored`):

```powershell
npx cf workflows instances list --workflow-name learn-mcp-step-13-sales-report --direction desc
```

Only the runs waiting for approval:

```powershell
npx cf workflows instances list --workflow-name learn-mcp-step-13-sales-report --status waiting
```

One run, with every step: its name (`register`, `plan-pages`, `read-page-1`, `read-page-2`, `compute-totals`, `save-report`, `wait-for-approval`, `publish`), when it started and ended, its saved result, and each attempt. Put a `report_id` in place of `<report_id>`:

```powershell
npx cf workflows instances get <report_id> --workflow-name learn-mcp-step-13-sales-report
```

Just the status and step count, without the step details:

```powershell
npx cf workflows instances get <report_id> --workflow-name learn-mcp-step-13-sales-report --simple true
```

What to look for:

- After R3, the run is `waiting`, and its last step is `wait-for-approval`, still open. Nothing is running: it uses no CPU until the approval arrives.
- After R6, the run is `complete`, `wait-for-approval` holds the approval event (approver and request ID), and `publish` returned `{"status":"published"}`.
- A step that was retried shows more than one attempt, each with its error, before the one that succeeded.

The live logs show `report_started`, `report_saved`, `report_approval_sent` and `report_published`:

```powershell
npx cf observability tail --worker learn-mcp-step-13
```

## Part 5: test that a failed step is retried

A real Neon failure can't be called up on demand in production, so the retry is tested locally, in the Workers runtime, against a throwaway Neon branch:

```powershell
npx vitest run test/report-workflow.test.ts -t "retries a page"
```

That test makes the step `read-page-1` fail twice with *Connection terminated unexpectedly*, as a Neon blip would. Cloudflare's test harness retries it (the step's policy is 3 retries, 10 s apart and doubling; the test skips the waits), the third attempt runs for real, and the finished report still counts every order exactly once.

Two more show what happens around it:

```powershell
npx vitest run test/report-workflow.test.ts -t "keeps failing"
```

The step fails on every attempt, so the retries run out: the report is marked `failed`, naming the step `read-page-1`, and the database error itself never reaches the user.

```powershell
npx vitest run test/report-workflow.test.ts -t "repeated page"
```

This reads the demo year in pages of 7, and every page twice. The pages add up exactly, because a retried page deletes its own rows before writing them again.

In production, the same retries appear in `npx cf workflows instances get` as extra attempts on a step.
