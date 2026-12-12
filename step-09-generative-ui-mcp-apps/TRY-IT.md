# Try step 9 in Claude and ChatGPT

Server: `https://learn-mcp-step-09.soban-mcp.workers.dev/mcp`

Step 9 adds three widgets: the **OrdersTable** (`list_orders`), the **SalesChart**
(`get_sales_summary`) and the **OrderForm** (`open_order_form`, which calls
`create_order` from inside the widget). This checklist tests them in Claude web,
Claude Desktop and ChatGPT: rendering, theming, tool callbacks and error states.

As in step 8: **Alice** (shared tier) in Claude, **Bob** (dedicated tier) in
ChatGPT, each in their own browser profile. Step 9 has its own sign-in database,
so step 8's accounts don't exist here: sign up again.

## Part 1: set up the two companies (terminal, in `step-09-generative-ui-mcp-apps`)

1. In profile A, open `https://learn-mcp-step-09.soban-mcp.workers.dev/sign-in`,
   click **New here? Create an account** and sign up as **Alice**. In profile B,
   do the same as **Bob**.
2. Find the two company IDs:
   ```powershell
   npx wrangler d1 execute learn-mcp-step-09-auth --remote --command "SELECT o.id, o.name, u.email FROM organization o JOIN member m ON m.organizationId = o.id JOIN user u ON u.id = m.userId"
   ```
3. Put Bob's company on the dedicated tier, **before** seeding it:
   ```powershell
   npm run tenant:set-tier:production -- <bob-company-id> dedicated HYPERDRIVE_ENTERPRISE_DEMO "Enterprise trial"
   ```
4. Seed both companies:
   ```powershell
   npm run seed:my-company:production -- <alice-company-id>
   ```
   ```powershell
   npm run seed:my-company:production -- <bob-company-id>
   ```
5. Load policies and embeddings (so the step 8 tools still work):
   ```powershell
   npm run embed:production -- <alice-company-id>=standard <bob-company-id>=enterprise
   ```

## Part 2: connect

- **Claude web** (profile A): **Settings → Connectors → Add custom connector**,
  paste the server URL, connect as **Alice**.
- **Claude Desktop**: the same connector appears there once added on the web
  (same account). Open a new chat and check it's switched on.
- **ChatGPT** (profile B): **Settings → Plugins** (developer mode), add the
  server URL, connect as **Bob**.

If a connector from step 8 is still on, turn it off in that chat, so the model
can't pick a step 8 tool by mistake.

## Part 3: the checklist

Start a **new chat for each prompt**. Tick each box per client.

| # | Check | Claude web | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- |
| **Rendering** | | | | |
| R1 | "Show me our orders from November." → the **OrdersTable** appears (not just text); rows are newest first; "Showing X of Y" line | ☐ | ☐ | ☐ |
| R2 | The model's reply gives a summary, not every row again | ☐ | ☐ | ☐ |
| R3 | "How have our sales gone month by month this year?" → the **SalesChart**, bars Jan to Nov 2026, labels like "Jun 2026", totals on top | ☐ | ☐ | ☐ |
| R4 | "What are our five best-selling products?" → chart by product, biggest first, note "Showing the top 5 of N products" | ☐ | ☐ | ☐ |
| R5 | Hover a bar → tooltip with the exact revenue | ☐ | ☐ | ☐ |
| R6 | The widget's height fits its content: no inner scrollbar, no big empty space | ☐ | ☐ | ☐ |
| R7 | Make the window narrow (or use the phone app): the table hides the extra columns and stays readable | ☐ | ☐ | ☐ |
| **Theming** | | | | |
| T1 | Light mode: text, borders and buttons match the client's look | ☐ | ☐ | ☐ |
| T2 | Switch the client to dark mode **with the widget open**: it changes without reloading, and all text stays readable | ☐ | ☐ | ☐ |
| T3 | Fonts look like the client's own, not a fallback serif font | ☐ | ☐ | ☐ |
| **Tool callbacks** | | | | |
| C1 | In the table from R1, press **Show more** → more rows are added under the old ones (the widget called `list_orders` itself) | ☐ | ☐ | ☐ |
| C2 | "New order for Lahore Mart: 10 Sugar 1kg and 5 Cooking Oil 5L." → the **OrderForm** opens **pre-filled** with that customer and both lines; the total is shown | ☐ | ☐ | ☐ |
| C3 | The customer and product lists are filled (the widget called the hidden `get_order_form_options`) | ☐ | ☐ | ☐ |
| C4 | The model did **not** ask you for missing details first, and did **not** call `create_order` itself | ☐ | ☐ | ☐ |
| C5 | Type order number `TRY-1` and press **Create order** → a receipt appears with the database's prices | ☐ | ☐ | ☐ |
| C6 | Then ask "What's the number of the order I just made?" → the model answers `TRY-1` without calling a tool (the widget told it with `updateModelContext`) | ☐ | ☐ | ☐ |
| C7 | Ask "Show me order TRY-1" → the table shows it: the form really saved it | ☐ | ☐ | ☐ |
| C8 | Does the client ask you to approve the widget's `create_order` call? Note what happens | ☐ | ☐ | ☐ |
| **Error states** | | | | |
| E1 | Open the form again, use order number `TRY-1` again → "Nothing was saved: Order TRY-1 already exists…", and the form keeps your input | ☐ | ☐ | ☐ |
| E2 | "New order: 3 Mystery Item for Karachi Foods" → the form opens with a warning that "Mystery Item" wasn't found | ☐ | ☐ | ☐ |
| E3 | Leave the order number empty → the **Create order** button stays disabled, with the reason shown | ☐ | ☐ | ☐ |
| E4 | "Show me orders from Atlantis Traders." → the table's empty state ("No orders match…"), not a broken widget | ☐ | ☐ | ☐ |
| E5 | "Show sales from 2030." → the chart's empty state | ☐ | ☐ | ☐ |
| E6 | "List orders from December 2026 to January 2026" (backwards dates) → a clear error message in the widget or reply, and the model explains it | ☐ | ☐ | ☐ |
| **Picking the right widget** | | | | |
| P1 | "Which orders included cooking oil?" → table | ☐ | ☐ | ☐ |
| P2 | "Who were our biggest customers last quarter?" → chart | ☐ | ☐ | ☐ |
| P3 | "I need to enter a new order." → empty form | ☐ | ☐ | ☐ |
| P4 | "Which customers haven't ordered in a while?" → text answer, no widget (`answer_business_question`) | ☐ | ☐ | ☐ |
| **Tenant isolation** | | | | |
| I1 | Bob's form (ChatGPT) lists only Bob's customers; type part of a name only Alice has in the search box → nothing | ☐ | ☐ | ☐ |
| I2 | Alice's `TRY-1` doesn't appear in Bob's "Show me order TRY-1" | ☐ | ☐ | ☐ |

Save one screenshot per client in this folder as `claude.png` and `chatgpt.png`
(the OrderForm receipt or the chart is a good choice).

## Part 4: where the clients may differ (watch for these)

These are the places the clients are known or likely to behave differently.
Write what you actually saw in `NOTES.md`; that is the real answer.

1. **Does ChatGPT render the widgets at all?** The official MCP Apps page lists
   Claude and Claude Desktop as supported hosts, but doesn't list ChatGPT, while
   the MCP Apps launch post says ChatGPT has shipped support. If ChatGPT shows
   only text, the tools still work (every result also has a text summary), and
   that is the fallback this server was built for.
2. **`updateModelContext` in ChatGPT (C6).** Developers on OpenAI's forum report
   that ChatGPT sometimes ignores this call for a widget that was just
   rendered (it works after a page refresh). If C6 fails in ChatGPT, the order
   was still saved (C7); the model just doesn't know about it yet.
3. **Hidden helper tool (C3).** `get_order_form_options` is marked app-only.
   A host that doesn't support that may show it to the model as a normal tool.
   Check whether the model ever calls it in chat.
4. **Approval of widget calls (C8).** Each client decides whether a tool call
   from a widget needs your approval. Some ask, some don't, and a write
   (`create_order`) may be treated differently from a read.
5. **Theme and fonts (T1 to T3).** The widgets use the host's style variables
   when the host sends them, and fall back to their own colours otherwise. A
   host that sends fewer variables gives a plainer look, but should never give
   unreadable text.
6. **Caching (Claude Desktop).** Desktop keeps widget HTML for a long time.
   Each build has a new `ui://` address (with a hash), so after a redeploy you
   should see the new version in a **new chat**; an old chat may keep the old one.
7. **Height (R6).** The widget reports its size to the host. Each host decides
   how tall to let it be, so a long table may scroll inside the widget in one
   client and grow in another.

## What to record in NOTES.md

For each client: which boxes passed, anything in Part 4 that happened, and a
note of what you would change.

Sources for Part 4: [MCP Apps overview](https://modelcontextprotocol.io/extensions/apps/overview),
[MCP Apps launch post](https://blog.modelcontextprotocol.io/posts/2026-01-26-mcp-apps/),
[OpenAI forum report on updateModelContext](https://community.openai.com/t/mcp-app-updatemodelcontext-silently-dropped-for-live-rendered-iframes-works-after-page-refresh/1379700).
