import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/tenant";
import { CUSTOMER_OPTIONS_SQL, PRODUCT_OPTIONS_SQL } from "../sales/order-form";
import { orderFormOptions, orderFormStart } from "../widgets/payloads";
import { widgetUri } from "../widgets/resources";
import { withStorage } from "./errors";
import { containsPattern, nameSearch } from "./inputs";

/** At most this many customers and products go to the form at once; a search narrows them. */
const OPTIONS_LIMIT = 200;

/** Today's date in UTC, as YYYY-MM-DD, the form's default order date. */
const todayUtc = () => new Date().toISOString().slice(0, 10);

/**
 * The OrderForm widget's two tools (step 9).
 *
 * open_order_form is what the model calls: it shows the form, pre-filled with
 * what the user already said, and saves nothing. The user checks the details
 * and presses Create order; only then does the widget call create_order
 * through the host. That press is the user's own confirmation, which
 * create_order's description asks for.
 *
 * get_order_form_options is for the widget only (visibility ["app"]): the
 * customers and products for its pickers. The host hides it from the model,
 * which doesn't need hundreds of names in its context. A call from the
 * widget carries the user's own token, like any other call, so it runs under
 * forTenant and returns only the caller's company's rows.
 */
export function registerOrderForm(server: McpServer): void {
  registerAppTool(
    server,
    "open_order_form",
    {
      title: "Open the new-order form",
      description:
        "Show the user an interactive new-order form in the chat for their company: they pick the customer and products from " +
        "lists, set quantities, see the total at today's list prices, and press Create order themselves. Use it whenever the user " +
        "wants to create, place, enter, record or take an order: 'new order for Lahore Mart', 'I need to enter an order', 'order 10 " +
        "cooking oil for Karachi Mart'. Prefer it to create_order, even when the user gave every detail, because the user checks " +
        "and confirms in the form. Pass whatever the user already said (customer, order number, products and quantities) to " +
        "pre-fill it; leave the rest out, and don't ask for missing details first, since the form asks. It saves nothing: the order " +
        "is created only when the user presses Create order, and you'll then be told its number. After calling it, just tell the " +
        "user the form is ready. Not for looking at existing orders: use list_orders.",
      inputSchema: z.strictObject({
        customer: z.string().trim().min(1).max(200).optional().describe("The customer's name or email, if the user said it."),
        order_number: z.string().trim().max(40).optional().describe("The order number, if the user said it, e.g. WEB-1001."),
        lines: z
          .array(
            z.strictObject({
              product: z.string().trim().min(1).max(200).describe("The product's name as the user said it."),
              quantity: z.number().int().min(1).max(100_000).describe("How many units."),
            }),
          )
          .max(50, "An order can have at most 50 lines.")
          .optional()
          .describe("Products and quantities the user already mentioned."),
      }),
      outputSchema: orderFormStart,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: widgetUri("order-form") } },
    },
    async ({ customer, order_number, lines }) => {
      const start = {
        order_date: todayUtc(),
        customer: customer ?? null,
        order_number: order_number ?? null,
        lines: lines ?? [],
      };
      const text =
        "Opened the new-order form for the user to fill in and confirm. Nothing is saved until they press Create order in the form. " +
        "If this chat can't show the form, ask the user for the order number, customer, products and quantities, confirm them, " +
        "then call create_order.";
      return { content: [{ type: "text", text }], structuredContent: start };
    },
  );

  registerAppTool(
    server,
    "get_order_form_options",
    {
      title: "Order form choices",
      description:
        "For the order form widget only: the signed-in user's company's customers (name, email, city) and products (name, " +
        `category, list price in PKR), up to ${OPTIONS_LIMIT} of each, alphabetically. search narrows both lists by name, email, ` +
        "city or category.",
      inputSchema: z.strictObject({
        search: nameSearch("search").describe("Only customers and products whose name (or email, city, category) contains this."),
      }),
      outputSchema: orderFormOptions,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      // "app": the widget can call it, the model doesn't see it.
      _meta: { ui: { visibility: ["app"] } },
    },
    async ({ search }, ctx) => {
      const result = await withStorage("load the order form's choices", () =>
        forTenant(ctx, async (db, { orgId }) => {
          const params = [orgId, search ? containsPattern(search) : null, OPTIONS_LIMIT];
          const customers = (await db.query<{ name: string; email: string; city: string; all_rows: number }>(CUSTOMER_OPTIONS_SQL, params)).rows;
          const products = (await db.query<{ name: string; category: string; list_price: number; all_rows: number }>(PRODUCT_OPTIONS_SQL, params)).rows;
          return { customers, products };
        }, { readOnly: true }),
      );
      if (!result.ok) return result.error;

      const { customers, products } = result.value;
      const options = {
        customers: customers.map(({ all_rows: _count, ...c }) => c),
        customers_total: customers[0]?.all_rows ?? 0,
        products: products.map(({ all_rows: _count, ...p }) => p),
        products_total: products[0]?.all_rows ?? 0,
      };
      const text = `${options.customers.length} of ${options.customers_total} customer(s) and ${options.products.length} of ${options.products_total} product(s)${search ? ` matching "${search}"` : ""}.`;
      return { content: [{ type: "text", text }], structuredContent: options };
    },
  );
}
