import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { orderText, saveOrder } from "../sales/save-order";
import { createdOrder } from "../widgets/payloads";
import { isoDate } from "./inputs";
import { withWriteLimit } from "./write-limit";

/** One order line, shared with add_to_draft (step 11). */
export const lineInput = z.strictObject({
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

/** An order number, shared with submit_draft (step 11). */
export const orderNumberInput = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9-]{1,40}$/, "order_number must be 1 to 40 letters, digits or '-', e.g. WEB-1001.");

/** A customer name or email, shared with add_to_draft (step 11). */
export const customerInput = z
  .string()
  .trim()
  .min(1, "customer can't be empty.")
  .max(200, "customer can be at most 200 characters.");

const inputSchema = z.strictObject({
  order_number: orderNumberInput
    .describe("The new order's number, e.g. WEB-1001. It must not be used yet in this company."),
  customer: customerInput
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

/**
 * create_order: records a new order and its lines for the caller's company.
 *
 * Everything happens in one forTenant transaction (saveOrder in
 * src/sales/save-order.ts, shared with submit_draft): find the customer, lock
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
        "given. The order and all its lines are saved together, or nothing is saved. Customer and product names must match " +
        "exactly; an unknown name is refused and nothing is saved. Confirm the details with the user before " +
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
    withWriteLimit(async ({ order_number, customer, order_date, lines }, ctx) => {
      // The work itself is shared with submit_draft (step 11): src/sales/save-order.ts.
      const result = await saveOrder(ctx, { order_number, customer, order_date, lines });
      if (!result.ok) return result.error;
      return { content: [{ type: "text", text: orderText("Created", result.order) }], structuredContent: result.order };
    }),
  );
}
