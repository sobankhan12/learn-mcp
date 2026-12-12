import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/tenant";
import { FIND_CUSTOMER_SQL, FIND_PRODUCTS_SQL, INSERT_LINES_SQL, INSERT_ORDER_SQL } from "../sales/create-order";
import { createdOrder, type CreatedOrder } from "../widgets/payloads";
import { notFound, type ToolErrorResult, toolError, withStorage } from "./errors";
import { isoDate } from "./inputs";

/** Today's date in UTC, as YYYY-MM-DD. */
const todayUtc = () => new Date().toISOString().slice(0, 10);

/** One day after today in UTC: the latest date an order may have (a user east of UTC is already a day ahead). */
const latestAllowedDate = () => new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);

const lineInput = z.strictObject({
  product: z
    .string()
    .trim()
    .min(1, "Each line needs a product name.")
    .max(200, "A product name can be at most 200 characters.")
    .describe("The product's exact name, e.g. 'Cooking Oil 5L' (case doesn't matter)."),
  quantity: z
    .number({ error: "quantity must be a whole number from 1 to 100000." })
    .int("quantity must be a whole number from 1 to 100000.")
    .min(1, "quantity must be at least 1.")
    .max(100_000, "quantity can be at most 100000.")
    .describe("How many units, 1 to 100000."),
});

const inputSchema = z.strictObject({
  order_number: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9-]{1,40}$/, "order_number must be 1 to 40 letters, digits or '-', e.g. WEB-1001.")
    .describe("The new order's number, e.g. WEB-1001. It must not be used yet in this company."),
  customer: z
    .string()
    .trim()
    .min(1, "customer can't be empty.")
    .max(200, "customer can be at most 200 characters.")
    .describe("The customer's exact name (e.g. 'Lahore Mart') or email. Case doesn't matter."),
  order_date: isoDate.optional().describe("The order's date, e.g. 2026-12-09. Leave out for today."),
  lines: z
    .array(lineInput)
    .min(1, "An order needs at least one line.")
    .max(50, "An order can have at most 50 lines.")
    // The table's key is (order, product), so one product appears once,
    // with its total quantity.
    .refine(
      (lines) => new Set(lines.map((l) => l.product.toLowerCase())).size === lines.length,
      "Each product may appear only once: add the quantities together into one line.",
    )
    .describe("The products and quantities. Prices are not sent: each line gets the product's current list price."),
});

// Shared with the OrderForm widget, which shows the saved order (src/widgets/payloads.ts).
const outputSchema = createdOrder;

type Created = CreatedOrder;

/**
 * create_order: records a new order and its lines for the caller's company.
 *
 * Everything happens in one forTenant transaction: find the customer, lock
 * and read the products' prices, insert the order, insert the lines with
 * those prices. If anything fails, the transaction rolls back and nothing is
 * saved, so there is never an order without its lines.
 *
 * Problems the model can fix come back as clear errors (isError: true):
 * a bad field (from the schema), an unknown customer or product (one
 * notFound message, the same whether it's missing or another company's),
 * or an order number already used.
 */
export function registerCreateOrder(server: McpServer): void {
  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Record a new sales order for the signed-in user's company: an order number, a customer, a date (default today) and " +
        "1 to 50 lines of product and quantity. Each line is priced at the product's current list price (PKR); prices can't be " +
        "given. The order and all its lines are saved together, or nothing is saved. Use the customer's and products' exact " +
        "names; if unsure, look them up with list_orders or get_sales_summary first. Confirm the details with the user before " +
        "calling, because this creates a real record. Prefer open_order_form, which lets the user pick, check and confirm the " +
        "order in a form (the form then calls this tool itself). Call create_order directly only when the chat can't show the " +
        "form, or the user has already confirmed every detail in the chat and asked you to save it.",
      inputSchema,
      outputSchema,
      // It writes, so not read-only. It only adds a record and never changes
      // or deletes one, so not destructive. Calling it twice with the same
      // order number doesn't make a second order but returns an error, so it
      // isn't idempotent either.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ order_number, customer, order_date, lines }, ctx) => {
      const date = order_date ?? todayUtc();
      if (date > latestAllowedDate()) {
        return toolError(`order_date ${date} is in the future. Use today's date or an earlier one.`);
      }

      const result = await withStorage("create the order", () =>
        forTenant(ctx, async (db, { orgId }): Promise<{ ok: true; order: Created } | { ok: false; error: ToolErrorResult }> => {
          // 1. The customer, by name or email.
          const customers = (await db.query<{ customer_id: string; name: string }>(FIND_CUSTOMER_SQL, [orgId, customer])).rows;
          const [found] = customers;
          if (!found) return { ok: false, error: notFound("customer", customer) };
          if (customers.length > 1) {
            return { ok: false, error: toolError(`More than one customer is called "${customer}". Use the customer's email instead.`) };
          }

          // 2. The products, locked so their prices can't change mid-order.
          const wanted = lines.map((l) => l.product.toLowerCase());
          const products = (await db.query<{ product_id: string; name: string; list_price: string }>(FIND_PRODUCTS_SQL, [orgId, wanted])).rows;
          const byName = new Map(products.map((p) => [p.name.toLowerCase(), p]));
          const missing = lines.find((l) => !byName.has(l.product.toLowerCase()));
          if (missing) return { ok: false, error: notFound("product", missing.product) };

          // 3. The order. No row back means the number is taken.
          const inserted = (await db.query<{ order_id: string }>(INSERT_ORDER_SQL, [orgId, order_number, found.customer_id, date])).rows[0];
          if (!inserted) {
            return {
              ok: false,
              error: toolError(`Order ${order_number} already exists in your company, so nothing was created. Use a new order number.`),
            };
          }

          // 4. The lines, priced from the products in the same statement.
          const ordered = lines.map((l) => byName.get(l.product.toLowerCase())!);
          const saved = (
            await db.query<{ product_id: string; quantity: number; unit_price: string }>(INSERT_LINES_SQL, [
              orgId,
              inserted.order_id,
              ordered.map((p) => p.product_id),
              lines.map((l) => l.quantity),
            ])
          ).rows;
          // Every line must have been written; anything else is a bug, and
          // throwing rolls back the whole order.
          if (saved.length !== lines.length) throw new Error(`create_order wrote ${saved.length} of ${lines.length} lines`);

          const nameOf = new Map(products.map((p) => [p.product_id, p.name]));
          const orderLines = saved.map((s) => {
            const unit = Number(s.unit_price);
            return { product: nameOf.get(s.product_id) ?? "", quantity: s.quantity, unit_price: unit, line_total: Math.round(unit * s.quantity * 100) / 100 };
          });
          const total = Math.round(orderLines.reduce((sum, l) => sum + l.line_total, 0) * 100) / 100;
          return { ok: true, order: { order_number, order_date: date, customer: found.name, lines: orderLines, total } };
        }),
      );
      if (!result.ok) return result.error;
      if (!result.value.ok) return result.value.error;

      const order = result.value.order;
      const text =
        `Created order ${order.order_number} for ${order.customer} on ${order.order_date}, total PKR ${order.total}:\n` +
        order.lines.map((l) => `- ${l.quantity} x ${l.product} at PKR ${l.unit_price} = PKR ${l.line_total}`).join("\n");
      return { content: [{ type: "text", text }], structuredContent: order };
    },
  );
}
