import { z } from "zod";

/**
 * The structured results that widgets read, as Zod schemas.
 *
 * One schema per tool output gives three things at once: the tool's
 * outputSchema (what the model and host are told), the runtime check the SDK
 * runs on structuredContent, and, through z.infer, the TypeScript type the
 * widget reads. The widgets import only the types (widgets/tsconfig.json
 * includes this file), so if a tool's output changes, the widget fails the
 * typecheck instead of failing in the chat.
 *
 * This file imports nothing but Zod, so the browser-side typecheck doesn't
 * pull in any Worker code.
 */

export const orderRow = z.object({
  order_number: z.string(),
  order_date: z.string(),
  customer: z.string(),
  city: z.string(),
  products: z.number().describe("How many different products are on the order."),
  units: z.number(),
  total: z.number().describe("Order value in PKR."),
});

/** list_orders' structuredContent: one page of orders. */
export const ordersPage = z.object({
  orders: z.array(orderRow),
  next_cursor: z.string().nullable().describe("Pass this as cursor to get the next page; null when this is the last page."),
  total_matching: z.number().nullable().describe("How many orders match the filters in all. Only on the first page; null on later pages."),
});

export type OrderRow = z.infer<typeof orderRow>;
export type OrdersPage = z.infer<typeof ordersPage>;

/** The filters list_orders was called with, which a next-page call must repeat (the cursor is bound to them). */
export interface OrderFiltersInput {
  from?: string;
  to?: string;
  customer?: string;
  product?: string;
  limit?: number;
}

const cell = z.union([z.string(), z.number(), z.null()]);

/** get_sales_summary's structuredContent: totals grouped by month, product or customer. */
export const salesSummary = z.object({
  group_by: z.enum(["month", "product", "customer"]),
  from: z.string().nullable(),
  to: z.string().nullable(),
  totals: z.object({ orders: z.number(), units: z.number(), revenue: z.number() }).describe("Everything in the range, not just the rows shown."),
  groups_shown: z.number(),
  groups_total: z.number().describe("How many groups exist; more than groups_shown means the list was cut at limit."),
  rows: z.array(z.record(z.string(), cell)).describe("One object per group. Money is PKR."),
});

export type SalesSummary = z.infer<typeof salesSummary>;

/** create_order's structuredContent: the saved order, priced by the database. */
export const createdOrder = z.object({
  order_number: z.string(),
  order_date: z.string(),
  customer: z.string(),
  lines: z.array(z.object({ product: z.string(), quantity: z.number(), unit_price: z.number(), line_total: z.number() })),
  total: z.number().describe("Order value in PKR."),
});

export type CreatedOrder = z.infer<typeof createdOrder>;

/** open_order_form's structuredContent: what the model already knows, to pre-fill the form. Nothing is saved. */
export const orderFormStart = z.object({
  order_date: z.string().describe("Today in UTC, the form's default date."),
  customer: z.string().nullable(),
  order_number: z.string().nullable(),
  lines: z.array(z.object({ product: z.string(), quantity: z.number() })),
});

export type OrderFormStart = z.infer<typeof orderFormStart>;

/** get_order_form_options' structuredContent: the pickers' choices, from the caller's company only. */
export const orderFormOptions = z.object({
  customers: z.array(z.object({ name: z.string(), email: z.string(), city: z.string() })),
  customers_total: z.number().describe("How many customers match; more than shown means narrow the search."),
  products: z.array(z.object({ name: z.string(), category: z.string(), list_price: z.number().describe("PKR.") })),
  products_total: z.number().describe("How many products match; more than shown means narrow the search."),
});

export type OrderFormOptions = z.infer<typeof orderFormOptions>;
