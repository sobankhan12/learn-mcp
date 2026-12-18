# Step 11 notes

Live server: `https://learn-mcp-step-11.soban2.workers.dev/mcp`

## What step 11 adds

Each signed-in user gets one **UserState** Durable Object (SQLite storage), named with the step 7 helper `tenantObjectName` as `org:<orgId>:user:<userId>`. The name comes only from the verified token, never from tool input. The `/mcp` handler stays stateless (`createMcpHandler` at module level); the state lives in the object, not in an MCP session.

UserState holds:

| What | How |
| --- | --- |
| **A draft order** that lasts between messages and chats | Tables `draft` and `draft_lines`. Tools `add_to_draft` (merges quantities, checks every name against the company's own customers and products first), `view_draft` (read-only, today's prices and an estimated total), `clear_draft` and `submit_draft` (saves the draft as a real order through the same transaction as `create_order`, then empties it; a retry after a failure recognises its own order instead of creating a second one) |
| **A rate limit** of 20 write-tool calls per user in any 60 seconds | Table `write_calls`. A sliding window, checked at the start of all 9 write tools by `withWriteLimit`, before the admin role check. Refused calls aren't counted. The error says when to try again, in seconds and as a UTC time, and carries the same facts as `structuredContent` (`error: "rate_limited"`, `retry_after_seconds`, `retry_at`) |
| **An alarm** that clears a draft untouched for 24 hours | Each change to the draft moves the alarm 24 hours later. `alarm()` checks the draft's real age, so an early or repeated alarm does no harm. Clearing or submitting the draft deletes the alarm, so an idle object isn't woken for nothing |

The object also records its owner (company and user) on first use and refuses any call whose caller doesn't match, as a second guard behind the naming.

`DURABLE-OBJECTS.md` has the plan and the plain-words explanation (naming, storage, consistency, alarms, and how this differs from `McpAgent`'s one object per session).

## Deploy

- Step 11 runs on a **new Cloudflare account** (`soban2.workers.dev`), because the old account had reached its limit of 10 Hyperdrive configs. Its D1 (`learn-mcp-step-11-auth`), KV and both Hyperdrives (query caching off) were created there, and the copies made on the old account were deleted. The step 11 folder is bound to that account with a `cf` auth profile, so earlier steps still deploy to the old one.
- Neon: branches `step-11` and `step-11-dev` in the shared project and in the enterprise project. The enterprise project is now at the free plan's 10 branches.
- `compatibilityDate` is `2026-12-15`: the local workerd in the vitest plugin didn't yet accept 2026-12-17.
- First deploy with `--secrets-file` (a fresh `BETTER_AUTH_SECRET` written to a temporary file and deleted straight after). Then `BETTER_AUTH_URL` was set to the new subdomain and redeployed. `/api/auth/jwks` was opened once before connecting (the step 10 lesson), and the first connection worked.
- Durable Object namespace (`npx cf durable-objects namespaces list`):

  ```
  name: learn-mcp-step-11_UserState   class: UserState   script: learn-mcp-step-11   use_sqlite: true
  id:   d65e41b6662d4cc59824e72161e2ceeb
  ```

- Users: Alice (`alice11@gmail.com`, shared tier) and Bob (`bob11@gmail.com`, dedicated tier, `HYPERDRIVE_ENTERPRISE_DEMO`). Both verified, seeded with 234 orders and embedded.

## Results

### Tests

- Full run (`npm test`): **304 of 306** the first time. Both failures were rule checks that caught my own new code, which is what they are for:
  1. The data matrix's "covers every tool the server lists" didn't know the four draft tools. They were added, attacked as company B with company A's customer, product and order number.
  2. "No tool knows which tier it uses" found `src/sales/save-order.ts` importing a type from `pg`. It now uses a `TenantDb` type from `src/db/tenant.ts`, so no tool file imports the database driver.
  After the fix those files pass (**49 of 49**). The isolation suites made many writes as the same admins and never hit the rate limit.
- `test/write-limit.test.ts` proves the limit with **30 truly simultaneous calls** (`Promise.all`): exactly 20 pass and 10 are refused, each with a wait between 1 and 60 seconds. It also checks the sliding refill, that refused calls aren't counted, that the same user ID in two companies has two counts, and (as a guard) that every tool not marked read-only is wrapped in `withWriteLimit`.
- `test/user-state.test.ts`: the same user ID in two companies never shares an object, and a caller who isn't the owner is refused.
- `test/draft-alarm.test.ts`: a 25-hour-old draft is cleared, a 23-hour-old one is kept and the alarm moved, running the alarm twice is safe, and clearing or submitting removes the alarm.

### Claude (Alice)

- `claude.png`: "Add 5 more sugar". `add_to_draft` merged it into the existing line: **15 × Sugar 1kg** and 3 × Cooking Oil 5L, one line per product. The answer reminds the model there is no customer yet.
- Before adding the customer, "Submit my draft as order DRAFT-A1" was refused: the draft had no customer, and nothing was saved. Claude asked which customer instead of inventing one. A clear, recoverable error.
- `claude2.png`: "It's for Lahore Mart". Claude called `add_to_draft` with the customer, then `submit_draft` as **DRAFT-A1**: 15 × Sugar 1kg at PKR 175 and 3 × Cooking Oil 5L at PKR 3,450, **total PKR 12,975**, dated 18 December 2026. The draft was empty afterwards.
- `claude3.png`: "Call clear_draft 30 times in a row…". Claude sent all 30 in **one parallel batch**: **20 worked and 10 failed**, the first error quoted exactly: *"Rate limit reached: you can make at most 20 changes a minute, so this call was not run and nothing was changed. Try the same call again in 35 seconds (after 02:51:08 UTC)…"*.
  - Claude then said the refusals "fit a fixed one-minute window rather than a sliding one", because all ten named the same retry time, 02:51:08 UTC. That reading is wrong: all 30 calls arrived within about a second, so the oldest counted call was the same for every refused one, and a sliding window gives every one of them the same retry time (that call's time plus 60 seconds). Only the countdown dropped (34 to 25 seconds), as the batch took time to run. The unit test shows the sliding behaviour directly. Lesson: a model reading its own tool results can explain them with confidence and still be wrong.

### ChatGPT (Bob)

- `chatgpt.png`: "What's in my draft order?" in a chat. `view_draft` showed the draft built in earlier messages: 3 × Cooking Oil 5L and 5 × Sugar 1kg, **estimated total PKR 11,225** at today's list prices, marked "Not submitted". ChatGPT drew it as a table.
- `chatgpt2.png`: "Submit my draft as order DRAFT-B1". ChatGPT **asked for confirmation first**, showing the order number, customer (Karachi Foods), lines and grand total.
- `chatgpt3.png`: after "yes", "Order successfully submitted": **DRAFT-B1** for Karachi Foods, 18 December 2026, total PKR 11,225, and "Your draft has been cleared".
- `chatgpt4.png`: the same "Call clear_draft 30 times in a row…" prompt. ChatGPT worked for **2 minutes 13 seconds**, so it ran the calls one after another, not at once. It reported **13 successful, 8 failed, 21 attempted** and 9 not attempted: it stopped early despite "don't stop when one fails". The first error it quoted is the server's rate-limit text ("Rate limit reached: you can make at most 20 changes…"), wrapped in its own "Error calling MCP tool" exception.
  - Only 13 succeeded before the limit, not 20. That means other write calls by Bob had landed in the same 60 seconds, most likely retries or earlier attempts that ChatGPT didn't count in its summary. I didn't check the server logs to confirm which calls they were. Even at ChatGPT's slow, one-by-one pace, the limit was reached, so asking for 30 calls was enough.

### Leak check

Alice's and Bob's drafts never showed the other's lines: Alice's draft was Lahore Mart with 15 sugar, Bob's was Karachi Foods with 5 sugar, each in its own object. Each saved order appears only in its own company.

### Differences I saw between clients

- **Confirmation before submitting:** ChatGPT showed the full order and asked "please confirm" before calling `submit_draft`. Claude submitted straight after the customer was added, because the earlier turn had already shown the draft and the user had asked to submit it.
- **Parallel calls:** Claude really sent the 30 calls as one parallel batch, so the server saw them almost at once: exactly 20 of 30 passed, as in the unit test. ChatGPT ran them one after another over 2 minutes, stopped after 21, and still hit the limit.
- **Display:** ChatGPT drew drafts and orders as tables with a status badge; Claude used plain lists.

## Reflection

- **What I learned:** A Durable Object's name must come from the verified token (`org:<orgId>:user:<userId>`), never from tool input, or one user could reach another user's draft. And because an object handles one request at a time, the 20-calls-a-minute limit is exact, even when 30 calls arrive at once.
- **What was hard and how I got past it:** My old Cloudflare account hit its limit of 10 Hyperdrive configs, so I moved step 11 to a new account and bound the step folder to it with a `cf` profile. Then the full test run failed twice on my own new code: a tool file imported the database driver, and the data matrix didn't know the draft tools. The rule tests caught both, and fixing them showed me why those rules exist.
- **What I will learn next on my own:** Cloudflare Queues for background work (step 12), and how Durable Object alarms behave with many users at scale.
