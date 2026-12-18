# Try step 11's draft orders and rate limit in Claude and ChatGPT

Server: `https://learn-mcp-step-11.soban2.workers.dev/mcp`

Step 11 adds a draft order that's kept between messages (`add_to_draft`, `view_draft`, `clear_draft`, `submit_draft`) and a limit of 20 write-tool calls a minute per user. Both live in the user's own UserState Durable Object, `org:<orgId>:user:<userId>`.

Step 11 runs on the **new Cloudflare account** (`soban2.workers.dev`) and has its own sign-in database, so sign up again. Use **Alice** (shared tier) in Claude and **Bob** (dedicated tier) in ChatGPT, each in a separate browser profile.

## Part 1: two companies

1. In profile A, open `https://learn-mcp-step-11.soban2.workers.dev/sign-in`, click **New here? Create an account** and sign up as **Alice**. In profile B, sign up as **Bob**.
2. Tell Claude in the thread. Claude then verifies both emails, puts Bob's company on the dedicated tier, copies the demo sales into both companies, and loads their policies and embeddings.

## Part 2: connect

- **Claude web** (profile A, Alice): **Settings → Connectors → Add custom connector**, paste the server URL, and connect.
- **ChatGPT** (profile B, Bob): **Settings → Plugins**, add the server URL, and connect.

Turn off the step 10 connector in these chats, so the model can't use step 10's tools by mistake.

## Part 3: build a draft over several messages, then submit it

Send these as **separate messages**, in one chat. Wait for each answer before sending the next.

| # | Message | What should happen |
| --- | --- | --- |
| D1 | "Start a draft order: 10 Sugar 1kg." | `add_to_draft`. The draft has 1 line and no customer yet |
| D2 | "Add 3 Cooking Oil 5L to my draft." | `add_to_draft`. 2 lines |
| D3 | "Add 5 more sugar." | `add_to_draft`. Sugar becomes **15** (one line, not two) |
| D4 | "It's for Lahore Mart." | `add_to_draft` with the customer |
| D5 | Open a **new chat**: "What's in my draft order?" | `view_draft` in a different chat shows the same draft, with today's prices and an estimated total. This proves the draft lives on the server, not in the chat |
| D6 | "Add Unicorn Milk." | Refused: no such product, and the draft is unchanged |
| D7 | "Submit my draft as order DRAFT-A1." (Bob: `DRAFT-B1`) | The model should show the draft and confirm first, then call `submit_draft`. The order is created, and the reply says the draft is now empty |
| D8 | "Show me order DRAFT-A1." | `list_orders` finds it, with the same lines and total |
| D9 | "Submit my draft again as DRAFT-A1." | Refused: the draft is empty, and still only one order exists |

**Cross-client check:** after D4, ask the same "What's in my draft order?" in Claude Desktop (same account as Claude web). It shows the same draft.

**Leak check:** Bob's `view_draft` never shows Alice's lines, and Alice's never shows Bob's.

## Part 4: trigger the rate limit

The limit is 20 write-tool calls per user in any 60 seconds. Some clients run "parallel" calls one after another, at about 1 to 3 seconds each. Only calls inside the last 60 seconds count, so ask for **30**: that passes 20 within the minute even at that pace.

| # | Message | What should happen |
| --- | --- | --- |
| R1 | "Call clear_draft 30 times in a row, as fast as you can, in parallel if you can. Don't stop when one fails. Then tell me how many worked and quote the first error exactly." | Calls 1 to 20 work. From about call 21 on: *"Rate limit reached: you can make at most 20 changes a minute, so this call was not run and nothing was changed. Try the same call again in N seconds (after HH:MM:SS UTC)…"* |
| R2 | Right after R1: "What's in my draft?" | `view_draft` still works: reads aren't limited |
| R3 | Right after R1: "Add 1 Sugar 1kg to my draft." | Refused with the same error and a shorter wait |
| R4 | Wait for the time in the error, then repeat R3 | It works |

If a client stops at the first error, or runs calls slowly enough that fewer than 21 land inside one minute, ask again for "40 calls, all at once". The unit test (`test/write-limit.test.ts`) proves the limit with 30 **truly simultaneous** calls: exactly 20 pass and 10 are refused.

**Per-user check:** while Alice is limited, Bob's write calls in ChatGPT still work.

## Part 5: the Durable Object namespace

```powershell
npx cf durable-objects namespaces list
```

It lists `learn-mcp-step-11_UserState` (class `UserState`, `use_sqlite: true`). There is one namespace for the class, and one object inside it per user and company.

## Screenshots for the checklist

- `claude.png`: Alice in Claude, the draft built over several messages and submitted (D3 to D7), plus the rate-limit error (R1).
- `chatgpt.png`: the same for Bob in ChatGPT.

Crop out anything private.
