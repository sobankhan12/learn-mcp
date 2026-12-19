# Try step 12's bulk import in Claude and ChatGPT

Server: `https://learn-mcp-step-12.soban2.workers.dev/mcp`

Step 12 adds `bulk_import_orders`, which checks a CSV, records the import and queues its orders in batches of 50, and `get_import_status`. The queue consumer saves the orders in the background. Orders whose message runs out of retries are marked failed by the dead-letter queue's consumer.

Step 12 has its own sign-in database, so sign up again. Use **Alice** (shared tier) in Claude and **Bob** (dedicated tier) in ChatGPT, each in a separate browser profile.

## Part 1: two companies

1. In profile A, open `https://learn-mcp-step-12.soban2.workers.dev/sign-in`, click **New here? Create an account**, and sign up as **Alice**. In profile B, sign up as **Bob**.
2. Tell Claude in the thread. Claude then:
   - verifies both emails;
   - puts Bob's company on the dedicated tier;
   - copies the demo sales into both companies (that includes order number `1234`, which the sample uses on purpose);
   - loads their policies and embeddings.

## Part 2: connect

- **Claude web** (profile A, Alice): **Settings → Connectors → Add custom connector**, paste the server URL, and connect.
- **ChatGPT** (profile B, Bob): **Settings → Plugins**, add the server URL, and connect.

Turn off the step 11 connector in these chats, so the model can't use step 11's tools by mistake.

## Part 3: the sample CSV

[`samples/orders-with-bad-rows.csv`](samples/orders-with-bad-rows.csv) has 20 lines, which make 15 orders. 8 orders are good and 7 are bad on purpose:

| Order | Lines | Problem | Caught by | Reason you should see |
| --- | --- | --- | --- | --- |
| IMP-1001 to IMP-1008 | 2 to 12 | none | | saved (8 orders) |
| IMP-1101 | 13 | unknown customer `Hyderabad Bazaar` | the consumer | No customer "Hyderabad Bazaar"… |
| IMP-1102 | 14 | unknown product `Golden Ghee 1kg` | the consumer | No product "Golden Ghee 1kg"… |
| IMP-1103 | 15 | date in 2099 | the tool, at once | order_date 2099-01-01 is in the future |
| IMP-1104 | 16 | quantity `many` | the tool, at once | quantity "many" must be a whole number |
| IMP-1105 | 17-18 | two different customers in one order | the tool, at once | different customers or dates |
| IMP-1106 | 19-20 | the same product twice in one order | the tool, at once | the same product appears on two lines |
| 1234 | 21 | order number already used (by the demo sales) | the consumer | Order 1234 already exists… |

The expected end state is: **15 orders, 8 saved, 7 failed, finished**.

## Part 4: import, then check until it finishes

Send these as **separate messages** in one chat. In Claude, attach the CSV file or paste its text. In ChatGPT, paste the text, because a file attachment may not reach the tool as text.

| # | Message | What should happen |
| --- | --- | --- |
| I1 | "Import this CSV with bulk_import_orders exactly as it is. Don't fix, drop or rewrite any row first: some rows are bad on purpose, and the tool must report them itself." followed by the CSV text (or the attached file) | The model should confirm first, because the import creates real orders. Then: *Import … started: 15 orders (20 lines). 11 queued in 1 batch(es)… 4 failed the CSV checks…* |
| I2 | "Check on that import." | `get_import_status`. Usually already finished, a few seconds later. If not, it shows `running` with `pending` above 0 |
| I3 | If it isn't finished: "Check again." Repeat until it says finished. | `finished: true`, 8 of 15 saved, 7 failed. All 7 failures are listed with their CSV lines and reasons |
| I4 | "Show me orders IMP-1001 and IMP-1004." | `list_orders` finds them, priced at today's list prices |
| I5 | "Import the same CSV again." | A second import starts. This time the 8 good orders also fail, with *already exists*, because the import never creates a duplicate order number |
| I6 | Open a **new chat**: "How did my last import go?" | `get_import_status` with no ID returns the latest import (I5's) |

The model is told not to call `get_import_status` in a loop, so it should ask you before checking again. That's the expected behaviour.

**Leak check:** in ChatGPT, Bob asks: "What's the status of import `<Alice's import_id>`?" He gets *No import … was started by you in this company*, the same answer as for a made-up ID.

**Member check (optional):** invite a member to Alice's company and ask, as that member, to run the import. It is refused, because only admins can start one. The same member can still read their own imports.

## Part 5: the queues

Run these, or ask Claude to run them, before I1 and again right after:

```powershell
npx cf queues metrics get 27c59e42e02844c4a058ea826aca2a8d
```

```powershell
npx cf queues metrics get 250176eadc884918905fe5dc4155df77
```

The first ID is `learn-mcp-step-12-order-imports`, and the second is its dead-letter queue. `backlog_count` should go back to 0 within a few seconds of I1, as soon as the consumer has acked the message. The dead-letter queue should stay at 0, because nothing failed 4 times. Metrics are approximate and can lag by a minute.

The live logs show the consumer at work: `import_queued`, then `import_batch_done` with saved, failed and skipped counts:

```powershell
npx cf observability tail --worker learn-mcp-step-12
```

## Screenshots for the submission

Save `claude.png` and `chatgpt.png` in this folder. Each should show a finished `get_import_status` result with 8 saved and 7 failed.
