import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/tenant";
import { COUNT_ORDERS_SQL, decodeCursor, encodeCursor, LIST_ORDERS_SQL, type OrderFilters } from "../sales/orders";
import { toolError, withStorage } from "./errors";
import { backwardsRange, containsPattern, fromDate, nameSearch, pageSize, toDate } from "./inputs";

const orderRow = z.object({
  order_number: z.string(),
  order_date: z.string(),
  customer: z.string(),
  city: z.string(),
  products: z.number().describe("How many different products are on the order."),
  units: z.number(),
  total: z.number().describe("Order value in PKR."),
});

type OrderRow = z.infer<typeof orderRow> & { order_id: string };

/**
 * list_orders: the caller's company's orders, newest first, a page at a time.
 *
 * A page is at most 50 small rows (no line items), so even the largest page
 * stays a few thousand tokens. The model gets next_cursor to ask for more,
 * and the first page says how many orders match in all, so it can tell the
 * user "showing 20 of 234" instead of paging through everything.
 */
export function registerListOrders(server: McpServer): void {
  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "List the signed-in user's company's orders, newest first, one page at a time. Each row is one order: number, date, customer, " +
        "city, how many products, units and total (PKR). Filter by date range, by customer name and by product name (both match part of " +
        "the name, ignoring case). When next_cursor is not null there are more orders: call again with the same filters and cursor set to " +
        "next_cursor. Don't page through everything to answer a total or a ranking: use get_sales_summary or answer_business_question for that.",
      inputSchema: z.strictObject({
        from: fromDate,
        to: toDate,
        customer: nameSearch("customer").describe("Only orders from customers whose name contains this, e.g. 'karachi'."),
        product: nameSearch("product").describe("Only orders that include a product whose name contains this, e.g. 'cooking oil'."),
        limit: pageSize(50, 20, "Orders per page"),
        cursor: z
          .string()
          .max(600, "cursor is too long: pass next_cursor exactly as list_orders returned it.")
          .optional()
          .describe("next_cursor from the previous page. Leave out for the first page."),
      }),
      outputSchema: z.object({
        orders: z.array(orderRow),
        next_cursor: z.string().nullable().describe("Pass this as cursor to get the next page; null when this is the last page."),
        total_matching: z.number().nullable().describe("How many orders match the filters in all. Only on the first page; null on later pages."),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ from, to, customer, product, limit, cursor }, ctx) => {
      const backwards = backwardsRange(from, to);
      if (backwards) return toolError(backwards);

      const filters: OrderFilters = { from, to, customer, product };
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
