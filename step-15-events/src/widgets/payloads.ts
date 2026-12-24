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
  order_number?: string;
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

// ---- The sales report (step 13; the TaskStatus widget, step 14) ------------

/** Every status a sales report's row can have (migrations 0015 and 0017). */
export const REPORT_STATUSES = ["running", "needs_confirmation", "awaiting_approval", "published", "refused", "expired", "failed", "cancelled"] as const;

const reportSummary = z.object({
  total_sales: z.string().describe("Total sales for the period, in the company's currency."),
  total_orders: z.number().int(),
  total_units: z.number().int(),
  best_month: z.string().nullable().describe("The month (YYYY-MM) with the highest sales, or null if there were none."),
  months: z
    .array(z.object({ month: z.string(), sales: z.string(), orders: z.number().int() }))
    .describe("Sales by month (YYYY-MM), oldest first, every month of the period, zero included. The TaskStatus widget charts these."),
  top_products: z.array(z.object({ product: z.string(), sales: z.string() })).describe("The three best-selling products."),
  top_customers: z.array(z.object({ customer: z.string(), sales: z.string() })).describe("The three biggest customers."),
});

/**
 * get_report_status's structuredContent, also the result of a finished
 * report task (tasks/get) and what the TaskStatus widget draws.
 */
export const reportStatusPayload = z.object({
  report_id: z.uuid(),
  year: z.number().int(),
  last_year: z.number().int().nullable().describe("The last year of a report over several years (generate_sales_report), or null for one year."),
  status: z
    .enum(REPORT_STATUSES)
    .describe(
      "running: still being built; needs_confirmation: a report of more than 12 months waiting for its starter to confirm the size " +
        "(planned_orders says how many orders); awaiting_approval: built and saved, waiting for an admin to approve it; published: approved; " +
        "refused: not published because the approver or starter lost the right; expired: nobody approved it in time; failed: see error; " +
        "cancelled: stopped before it was built (see error for who or why).",
    ),
  finished: z.boolean().describe("True when the report will not change any more without someone acting on it."),
  planned_orders: z.number().int().nullable().describe("The orders a long report will read, once counted; null otherwise."),
  current_step: z.string().describe("The step the run is on, or the last one it finished: register, plan-pages, read-page-N, compute-totals, save-report."),
  pages_done: z.number().int(),
  pages_total: z.number().int().nullable().describe("Pages of up to 200 orders to read; null until the run has counted them."),
  error: z.string().nullable().describe("Why the report failed or was refused, and what to do next."),
  started_by_you: z.boolean(),
  started_at: z.string().describe("When the report was started, in UTC."),
  updated_at: z.string().describe("When the run last made progress, in UTC."),
  summary: reportSummary.nullable().describe("A short summary of the finished report; null until it is built."),
});

export type ReportStatusPayload = z.infer<typeof reportStatusPayload>;

/** generate_sales_report's structuredContent when it answers without a task: the report it started. */
export const startedReportPayload = z.object({
  report_id: z.uuid(),
  year: z.number().int(),
  last_year: z.number().int().nullable(),
  status: z.literal("running"),
});

export type StartedReportPayload = z.infer<typeof startedReportPayload>;

/**
 * generate_sales_report's structuredContent when a report of more than 12
 * months needs the user's OK first and the client can't ask through a task
 * (the two-call fallback). Nothing is started yet. The TaskStatus widget
 * shows it as a confirmation card; its Run button is the user's yes.
 */
export const confirmSizePayload = z.object({
  kind: z.literal("confirm_size"),
  year: z.number().int(),
  last_year: z.number().int(),
  months: z.number().int(),
  orders: z.number().int(),
  pages: z.number().int(),
});

export type ConfirmSizePayload = z.infer<typeof confirmSizePayload>;
