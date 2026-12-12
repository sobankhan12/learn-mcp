# Step 09 notes

Live server: `https://learn-mcp-step-09.soban-mcp.workers.dev/mcp`

## What step 9 adds

Three React widgets rendered in the chat through MCP Apps, using only the standard `@modelcontextprotocol/ext-apps` APIs, so the same code runs in Claude and ChatGPT:

| Widget | Shown by | What it does |
| --- | --- | --- |
| **OrdersTable** | `list_orders` | Shows individual orders in a table. **Show more** loads the next page by calling `list_orders` again through the host. |
| **SalesChart** | `get_sales_summary` | Bar chart of revenue by month, product or customer, with totals. Display only. |
| **OrderForm** | `open_order_form` (new) | Customer and product pickers, quantities and a live total. **Create order** calls `create_order` from inside the widget, then tells the model the new order number with `updateModelContext`. |

A new helper tool, `get_order_form_options`, fills the form's lists. It is marked `visibility: ["app"]`, so only the widget calls it and the model never sees it. The tool descriptions now tell the model which widget fits which question: the table for specific orders, the chart for totals, trends and rankings, the form for a new order.

## Results

- **Tests:** the full `npm test` passed 250 of 250, both isolation suites included, before the last change (the tool descriptions). After that change I ran only the affected test files, 37 of 37, including three new description tests. The isolation suites (`data-matrix` and `tenancy/cross-tenant`) now also call `open_order_form` and `get_order_form_options` as the other company. `test/widgets.test.ts` checks that every widget is served as self-contained HTML under a hashed `ui://` address, that each tool links to the right widget, that the options tool is app-only, that payloads stay under 30,000 characters, and that each description names its widget.
- **Widget sizes:** order-form 454.5 KB, orders-table 450.8 KB, sales-chart 450.4 KB (React plus the ext-apps SDK in each one). The build fails above 600 KB.
- **Claude** (`claude.png`): a question about November's orders drew the OrdersTable, 20 of 20 orders from 1 to 30 Nov 2026, in Claude's dark theme.
- **ChatGPT** (`chatgpt.png`): a month-by-month sales question drew the SalesChart, Jan to Nov 2026, total Rs 6,039,155 from 213 orders, in ChatGPT's light theme.
- The rest of the client checklist is in `TRY-IT.md`.

### Differences I saw between clients

- **Both clients rendered the widgets.** ChatGPT isn't on the MCP Apps page's list of supported hosts, but it drew the chart.
- **Height:** in both clients the widget is shorter than its content and scrolls inside. The widget reports its size, and each host decides how tall it may grow.
- **Theme:** Claude passed its dark theme and ChatGPT its light one, and the widgets followed both.
- **Header:** Claude shows the connector and tool name (`learn-mcp-step-09 · list_orders`, marked Unverified). ChatGPT shows the tool's title ("Opened Summarize sales").
- _Add anything else from TRY-IT.md Part 4: updateModelContext in ChatGPT, approval of the widget's create_order call, whether the hidden options tool ever showed up._

## How a widget works, end to end

1. **The user asks** ("new order for Lahore Mart: 10 Sugar 1kg"). The model reads the tool descriptions and picks `open_order_form`, passing only what the user said.
2. **The tool's result goes to the host.** It holds a text summary for the model and `structuredContent` for the widget. The tool also lists `_meta.ui.resourceUri`, for example `ui://stockroom/order-form-73a90ddb.html`.
3. **The host reads that `ui://` resource** from our server and draws it in a sandboxed iframe. The HTML holds no data and is the same for every company.
4. **The widget connects** to the host with `useApp` and receives the tool's input and result. It takes the host's theme variables with `useHostStyles`.
5. **The widget calls tools back through the host** (`app.callServerTool`). It can't reach the network itself. The host sends the call to `/mcp` with the user's own token, so the server resolves the company and role exactly as it does for a model call, and `create_order` runs its normal checks in one transaction.
6. **The widget tells the model** what the user did (`app.updateModelContext`), so a follow-up like "what was that order number?" can be answered.

`WIDGETS.md` has the full plan and the call-back diagram (section 8), plus prompts that should each pick a different widget (section 9).

## Files changed in step 9, and why

- `vite.widgets.config.ts`, `scripts/build-widgets.ts`: build each `widgets/<name>/` into one self-contained HTML file. The script checks it loads nothing from outside and stays under the size limit, then writes `src/widgets/bundles.generated.ts` (git-ignored), because a Worker can't read files at run time.
- `src/widgets/resources.ts`: registers each widget as a `ui://` resource. A hash in the address makes hosts fetch a new build.
- `src/widgets/payloads.ts`: one Zod schema per widget payload. The tools use it as their `outputSchema`, and the widgets get their types from it, so the two can't drift apart.
- `src/tools/list-orders.ts`, `get-sales-summary.ts`: linked to their widgets with `registerAppTool`, and given new descriptions for picking the right widget.
- `src/tools/order-form.ts`, `src/sales/order-form.ts` (new): `open_order_form` and the app-only `get_order_form_options`, both scoped to the signed-in company with `forTenant`.
- `src/tools/create-order.ts`, `answer-business-question.ts`: descriptions now point to the form and to the table and chart tools.
- `widgets/shared/`: the connection hook, theme CSS built on the host's variables, and number and date formatting.
- `widgets/orders-table/`, `widgets/sales-chart/`, `widgets/order-form/`: the three widgets.
- `test/widgets.test.ts` (new), `test/data-matrix.test.ts`, `test/tenancy/cross-tenant.test.ts`: widget tests, and the new tools added to the isolation suites.
- `package.json`: React, ext-apps and the Vite build. `dev`, `test` and `deploy` build the widgets first.
- `WIDGETS.md`, `TRY-IT.md`: the plan and the client test checklist.

## What I do by hand

- Set the `BETTER_AUTH_SECRET` secret in my own terminal.
- Sign up Alice and Bob, connect the server in Claude and ChatGPT, and run the checks in `TRY-IT.md`.
- Review, commit, tag `step-09-done` and push in GitHub Desktop.

## Reflection

- **What I learned:** _in my own words_
- **What was hard and how I got past it:** _in my own words_
- **What I will learn next on my own:** _in my own words_
