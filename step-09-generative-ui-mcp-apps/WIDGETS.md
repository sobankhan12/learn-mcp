# Step 9 plan: MCP Apps widgets

This plan adds three React widgets to the step 8 server. They use only the standard
MCP Apps APIs from `@modelcontextprotocol/ext-apps`, so the same widgets work in
Claude and in ChatGPT. A host that can't show widgets still gets the tool's text,
so nothing breaks there.

## 1. How a widget works (in one picture)

```
model calls list_orders ──> server runs the tool (same SQL, same tenant checks)
                            returns text  +  structuredContent (the rows)
                            tool's _meta.ui.resourceUri = ui://stockroom/orders-table-<hash>.html
host reads that ui:// resource ──> server returns one self-contained HTML file
host shows it in a sandboxed iframe and passes the tool result into it
widget (React) draws the table from structuredContent
```

- The **tool** returns data, never HTML. The **resource** returns the HTML.
- The widget talks to the host only through the `App` class (`useApp` in React).
  Inside the iframe there are no network calls, no `window.open`, no cookies.
- If the widget needs more data, it calls a tool on our server through the host
  (`app.callServerTool`). That call carries the user's own token, so the
  tenant checks from steps 6 and 7 still apply. Nothing about the company comes
  from the widget.

## 2. The widgets

| Widget | Shown by | What it does | Calls back |
| --- | --- | --- | --- |
| OrdersTable | `list_orders` | Table of one page of orders, "showing 20 of 234", a **Next page** button | `list_orders` with `next_cursor` |
| SalesChart | `get_sales_summary` | Bar chart by month, product or customer, with totals | none (display only) |
| OrderForm | `open_order_form` (new) | Customer and product pickers, quantities, live total, **Create order** button | `get_order_form_options`, `create_order` |

Tool changes:

- `list_orders` and `get_sales_summary`: same inputs, outputs and SQL. They move
  from `server.registerTool` to `registerAppTool` (the ext-apps helper, which
  only adds `_meta.ui.resourceUri`). Their text stays, for hosts without widgets
  and for the model's own reasoning.
- New `open_order_form` (read-only): opens the form, optionally pre-filled with
  what the user already said (customer, products, quantities). It writes
  nothing. The user presses **Create order**, and only then the widget calls
  `create_order`. That press is the user's confirmation.
- New `get_order_form_options` (read-only, `visibility: ["app"]`): the
  company's customers and products with list prices, for the pickers (capped,
  for example 200 of each, with a search filter). Hidden from the model's tool
  list because only the form needs it. It still runs under `forTenant`, so it
  only sees the caller's company.
- `create_order` is unchanged and still callable by the model in a host
  without widgets.

Why a form widget rather than elicitation: picking from a long, searchable list
of products and seeing the total update is what elicitation can't do.

## 3. Build setup

Widgets are bundled with **Vite** into **one HTML file each**, with all
JavaScript and CSS inlined. That is required, because the iframe's security
policy blocks loading scripts from anywhere else.

New packages (pinned):

| Package | Version | Why |
| --- | --- | --- |
| `@modelcontextprotocol/ext-apps` | 2.0.4 | `registerAppTool`/`registerAppResource` on the server, `useApp` and host styles in React. Built for MCP SDK v2 |
| `react`, `react-dom` | 19.3.1 | The widget UI |
| `vite` (dev) | 8.4.2 | Bundles each widget |
| `@vitejs/plugin-react` (dev) | 6.3.1 | JSX for Vite |
| `vite-plugin-singlefile` (dev) | 2.3.4 | Inlines JS and CSS into the single HTML file |
| `@types/react`, `@types/react-dom` (dev) | 19.x | Types |

No charting library: the SalesChart is a small hand-written SVG, which keeps the
bundle small and the code readable.

Folder layout:

```
widgets/                     # browser code, its own tsconfig (DOM + JSX)
  orders-table/index.html, main.tsx
  sales-chart/index.html, main.tsx
  order-form/index.html, main.tsx
  shared/
    use-stockroom-app.ts     # useApp + host theme + host style variables
    theme.css                # colors as CSS variables, light and dark
    format.ts                # PKR and date formatting
vite.widgets.config.ts       # one build per widget (singlefile needs one entry)
scripts/build-widgets.ts     # builds each widget, then writes the module below
src/widgets/
  bundles.generated.ts       # git-ignored: export const ORDERS_TABLE_HTML = "...", plus a short hash each
  resources.ts               # registerAppResource for each widget
  payloads.ts                # types the widgets read, inferred from the tools' Zod output schemas
```

Why a generated `.ts` module instead of reading files: a Worker has no file
system at run time. A generated TypeScript module is bundled by Wrangler and is
also seen by the Workers-runtime tests and by `tsc`, with no extra Wrangler rules.

Scripts:

- `build:widgets`: `node scripts/build-widgets.ts`
- `predev`, `pretest`, `pretypecheck`, `predeploy`: run `build:widgets` first,
  so nobody can deploy or test with a stale widget.

**Cache busting.** Each resource URI carries a short hash of its HTML
(`ui://stockroom/orders-table-3f9a1c2e.html`). Claude Desktop keeps widget HTML
for a long time. A new build means a new URI, so hosts fetch the new version.

**One schema.** The widgets import the tools' output **types** (type-only
imports from `src/widgets/payloads.ts`), which are inferred from the same Zod
schemas the tools validate with. If a tool's output changes, the widget fails
the typecheck instead of failing in the chat.

## 4. Portability rules (Claude and ChatGPT)

- Only `@modelcontextprotocol/ext-apps` APIs: `useApp`, `ontoolresult`,
  `callServerTool`, `updateModelContext`, `sendMessage`, `getHostContext`,
  `useHostStyles`, `openLink`. No `window.openai`, nothing Claude-only.
- Read data from `structuredContent`, not by parsing the text.
- Follow the host theme: the `dark` class from `hostContext.theme`, host style
  variables where given, our own fallbacks where not. Respect `safeAreaInsets`.
- `autoResize: true` so the iframe height follows the content.
- No external images, fonts or scripts, so the resource needs no CSP domains.
- After the form creates an order, `updateModelContext` tells the model the new
  order number without adding a chat message.

## 5. Size budget

- Tool results stay small: `list_orders` is at most 50 short rows and
  `get_sales_summary` at most 24 groups, well under hosts' limits (about 150,000
  characters). `get_order_form_options` is capped and searchable.
- Each widget HTML is about 450 KB (about 130 KB compressed): React is about
  190 KB, and the ext-apps `App` checks every host message with Zod, about
  250 KB more. The build prints each size and fails above 600 KB.

## 6. Tests

Workers-runtime tests (Vitest), added to the quick suite:

- `tools/list` shows `_meta.ui.resourceUri` on the three widget tools, and
  `get_order_form_options` carries `visibility: ["app"]`.
- Every `ui://` resource reads back as `text/html;profile=mcp-app`, contains no
  `<script src=` or external URL, and stays under the size limit.
- `list_orders` and `get_sales_summary` still return the same text and
  structured content as in step 8.
- `open_order_form` writes nothing.
- **Tenant isolation:** `get_order_form_options` only returns the caller's
  company's customers and products, in the tenancy suite and the data matrix.

By hand:

- Locally with `npm run dev` and the MCP Inspector, then deployed in Claude and
  in ChatGPT (`claude.png`, `chatgpt.png`).
- A host without widgets: the text answers still read well.

## 7. Order of work (matches the step's prompts)

1. Prompt 3: packages, Vite config, build script, generated module, scripts, one
   "hello" widget resource to prove the pipeline end to end.
2. Prompt 4: OrdersTable linked to `list_orders`.
3. Prompt 5: SalesChart, then OrderForm with `open_order_form`,
   `get_order_form_options` and the call to `create_order`.
4. Prompt 6: tool and widget descriptions, so the model picks the table, chart
   or form from what the user asks.

## 8. How a widget calls a tool back through the host

The OrderForm is the example (`widgets/order-form/main.tsx`). The widget never
talks to the server itself: the iframe has no network access. It asks the
**host** (Claude or ChatGPT) to make the call, and the host sends it to our
server over its own connection, with the user's own token.

```
 OrderForm (iframe)              Host (Claude / ChatGPT)            Our server (/mcp)
 ──────────────────              ───────────────────────            ─────────────────
 app.callServerTool({            postMessage arrives  ──────────>   tools/call create_order
   name: "create_order",         (ui/... JSON-RPC)                  Bearer <user's token>
   arguments: {...} })                                              tenant from the token,
                                                                    Zod checks, one transaction
 result.structuredContent  <───  forwards the result  <──────────   { content, structuredContent }
 shows the receipt
 app.updateModelContext(...) ──> the model now knows the new order (no chat message)
```

In code, the three calls the form makes:

```ts
// 1. Fill the pickers (a tool the model can't see: visibility ["app"]).
await app.callServerTool({ name: "get_order_form_options", arguments: {} });

// 2. The user presses Create order: the same create_order the model can call.
const result = await app.callServerTool({
  name: "create_order",
  arguments: { order_number: "WEB-1001", customer: "orders@lahoremart.pk", order_date: "2026-12-12",
               lines: [{ product: "Sugar 1kg", quantity: 2 }] },
});
// result.isError + result.content: the tool's own message ("Order WEB-1001 already exists ...")
// result.structuredContent: the saved order, priced by the database

// 3. Tell the model, quietly, so "what did I just order?" has an answer.
await app.updateModelContext({ content: [{ type: "text", text: "The user created order WEB-1001 ..." }] });
```

Why this is safe:

- The call carries the **user's** token, so the server resolves the company,
  user and role exactly as for a model call. The widget can't choose another
  company: no tool takes a company ID.
- `create_order` runs its normal checks (Zod input schema, customer and
  products looked up in the caller's company, one transaction), so a widget
  can't do anything the model couldn't.
- Nothing is saved until the user presses **Create order**: `open_order_form`
  only shows the form. That press is the user's confirmation.
- `get_order_form_options` is hidden from the model (`visibility: ["app"]`),
  but it is still a normal tool behind the same sign-in and `forTenant`, and
  the isolation suites call it as another company.

The OrdersTable uses the same path for **Show more** (`list_orders` with the
same filters and `next_cursor`). The SalesChart is display only and calls
nothing back.

## 9. How the model picks a widget, and prompts to try

The model only sees the tool descriptions, so each description says three
things: which widget it shows, the kinds of asks it is for (with example
questions), and which tool to use instead for the other kinds.

| The user wants to... | Tool | Widget |
| --- | --- | --- |
| see, browse, find or check specific orders | `list_orders` | OrdersTable |
| know how much, a trend, a ranking, or a chart | `get_sales_summary` | SalesChart |
| create, place, enter or record an order | `open_order_form` | OrderForm |

`answer_business_question` stays for its fixed list of questions (no widget)
and now points to the two widget tools for orders, totals, trends and rankings.
`create_order` now says to prefer the form.

Prompts to try in Claude and ChatGPT after deploying (start a new chat for
each, so earlier answers don't steer the choice):

**OrdersTable** (`list_orders`)
1. Show me our orders from last week.
2. What did Karachi Mart order in November?
3. Which orders included cooking oil?

**SalesChart** (`get_sales_summary`)
4. How have our sales gone month by month this year?
5. What are our five best-selling products?
6. Who were our biggest customers last quarter?

**OrderForm** (`open_order_form`)
7. I need to enter a new order.
8. New order for Lahore Mart: 10 Sugar 1kg and 5 Cooking Oil 5L.
9. Place an order for Karachi Mart.

Checks for each one: the right widget appears; the reply gives the takeaway
instead of repeating every row; in prompt 8 the form is pre-filled; nothing is
saved until you press **Create order**, and after it the model knows the new
order number ("What's the number of the order I just made?").

One that should show no widget: "Which customers haven't ordered in a
while?" (answer_business_question's inactive_customers question).
