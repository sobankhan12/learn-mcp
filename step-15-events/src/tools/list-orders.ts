import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/tenant";
import { COUNT_ORDERS_SQL, decodeCursor, encodeCursor, LIST_ORDERS_SQL, type OrderFilters } from "../sales/orders";
import { ordersPage, type OrderRow as WidgetOrderRow } from "../widgets/payloads";
import { widgetUri } from "../widgets/resources";
import { toolError, withStorage } from "./errors";
import { backwardsRange, containsPattern, fromDate, nameSearch, pageSize, toDate } from "./inputs";

// The output schema lives in src/widgets/payloads.ts so the OrdersTable
// widget reads the same type the tool returns.
type OrderRow = WidgetOrderRow & { order_id: string };

/**
 * list_orders: the caller's company's orders, newest first, a page at a time.
 *
 * A page is at most 50 small rows (no line items), so even the largest page
 * stays a few thousand tokens (about 7 KB), far under hosts' result limits
 * (about 150,000 characters in Claude). The model gets next_cursor to ask for
 * more, and the first page says how many orders match in all, so it can tell
 * the user "showing 20 of 234" instead of paging through everything. The
 * OrdersTable widget reads the same page from structuredContent.
 */
export function registerListOrders(server: McpServer): void {
  // registerAppTool is the standard ext-apps helper: the same as
  // server.registerTool, plus the _meta.ui link to the widget.
  registerAppTool(
    server,
    "list_orders",
    {
      title: "List orders",
      description:
        "Show the signed-in user's company's individual orders as an interactive table in the chat (newest first), with a Show more " +
        "button for the next page. Use it when the user wants to see, browse, find or check specific orders: 'show me last week's " +
        "orders', 'what did Karachi Mart order in June?', 'which orders included cooking oil?', 'find order WEB-1001'. Each row is one " +
        "order: number, date, customer, city, how many products, units and total (PKR). Filter by date range, by customer name and by " +
        "product name (both match part of the name, ignoring case), or look up one order by its order_number. The table already shows the rows, so don't repeat them all in your " +
        "reply: say how many matched and anything notable. When next_cursor is not null there are more orders; call again with the same " +
        "filters and cursor = next_cursor only if the user asks. Not for totals, trends or rankings (how much, how sales are going, best " +
        "sellers): use get_sales_summary, which draws a chart. Not for creating an order: use open_order_form.",
      inputSchema: z.strictObject({
        from: fromDate,
        to: toDate,
        customer: nameSearch("customer").describe("Only orders from customers whose name contains this, e.g. 'karachi'."),
        product: nameSearch("product").describe("Only orders that include a product whose name contains this, e.g. 'cooking oil'."),
        order_number: z
          .string()
          .trim()
          .min(1, "order_number can't be empty.")
          .max(40, "order_number can be at most 40 characters.")
          .optional()
          .describe("Only the order with this exact number, e.g. WEB-1001 (from the user or an order.created event)."),
        limit: pageSize(50, 20, "Orders per page"),
        cursor: z
          .string()
          .max(600, "cursor is too long: pass next_cursor exactly as list_orders returned it.")
          .optional()
          .describe("next_cursor from the previous page. Leave out for the first page."),
      }),
      outputSchema: ordersPage,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      // Step 9: hosts that support MCP Apps show the result in the OrdersTable
      // widget. Others ignore this and show the text below, which stays the
      // full answer, so nothing depends on the widget.
      _meta: { ui: { resourceUri: widgetUri("orders-table") } },
    },
    async ({ from, to, customer, product, order_number, limit, cursor }, ctx) => {
      const backwards = backwardsRange(from, to);
      if (backwards) return toolError(backwards);

      const filters: OrderFilters = { from, to, customer, product, order_number };
      let after: { date: string; id: string } | null = null;
      if (cursor !== undefined) {
        const decoded = decodeCursor(cursor, filters);
        if (!decoded.ok) return toolError(decoded.reason);
        after = decoded;
      }

      const result = await withStorage("list orders", () =>
        forTenant(ctx, async (db, { orgId }) => {
          const filterParams = [
            orgId,
            from ?? null,
            to ?? null,
            customer ? containsPattern(customer) : null,
            product ? containsPattern(product) : null,
            order_number ?? null,
          ];
          // One row more than the page, so we know whether another page exists
          // without a second query.
          const rows = (await db.query<OrderRow>(LIST_ORDERS_SQL, [...filterParams, after?.date ?? null, after?.id ?? null, limit + 1])).rows;
          const matching = after ? null : ((await db.query<{ matching: number }>(COUNT_ORDERS_SQL, filterParams)).rows[0]?.matching ?? 0);
          return { rows, matching };
        }, { readOnly: true }),
      );
      if (!result.ok) return result.error;

      const { rows, matching } = result.value;
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      const nextCursor = rows.length > limit && last ? encodeCursor(last, filters) : null;
      // order_id is our internal key: it lives only inside the cursor.
      const orders = page.map(({ order_id: _internal, ...order }) => order);

      const filterText = [
        from || to ? `${from ?? "start"} to ${to ?? "latest"}` : null,
        customer ? `customer contains "${customer}"` : null,
        product ? `product contains "${product}"` : null,
        order_number ? `order number ${order_number}` : null,
      ]
        .filter(Boolean)
        .join(", ");
      const heading =
        orders.length === 0
          ? `No orders${filterText ? ` for ${filterText}` : ""}${after ? " after the previous page" : ""}.`
          : `${matching !== null ? `${matching} order(s) match${filterText ? ` (${filterText})` : ""}. ` : ""}Showing ${orders.length}, newest first:`;
      const lines = orders.map((o) => `- ${o.order_number} | ${o.order_date} | ${o.customer} (${o.city}) | ${o.products} products, ${o.units} units | PKR ${o.total}`);
      const more = nextCursor ? "\nMore orders: call list_orders again with the same filters and cursor = next_cursor." : "";

      return {
        content: [{ type: "text", text: [heading, ...lines].join("\n") + more }],
        structuredContent: { orders, next_cursor: nextCursor, total_matching: matching },
      };
    },
  );
}
