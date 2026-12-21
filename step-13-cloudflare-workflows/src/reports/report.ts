import { z } from "zod";
import type { TotalsRow } from "../sales/reports";
import { tenantEnvelopeSchema } from "../tenant/keys";

/**
 * The shapes of the year-end sales report (step 13, WORKFLOWS.md): the
 * Workflow's params, and the finished report it saves.
 */

/** Cloudflare's rule for a Workflow instance ID; a UUID always fits it. */
const INSTANCE_ID = /^[a-zA-Z0-9_][a-zA-Z0-9-_]{0,99}$/;

/**
 * What start_sales_report passes to the Workflow (event.payload): the step 7
 * tenant envelope (company, user, request; no role, because a role captured
 * now could be stale when a step runs) and what to report on. The report ID
 * is also the instance ID.
 */
export const reportParamsSchema = z.strictObject({
  v: z.literal(1),
  tenant: tenantEnvelopeSchema,
  reportId: z.uuid().regex(INSTANCE_ID),
  year: z.int().min(2000).max(2100),
});

export type ReportParams = z.infer<typeof reportParamsSchema>;

/** The finished report, as saved in sales_reports.report and summarised by get_report_status. */
export const salesReportSchema = z.strictObject({
  year: z.int(),
  total_sales: z.string(),
  total_orders: z.int(),
  total_units: z.int(),
  months: z.array(z.strictObject({ month: z.string(), sales: z.string(), orders: z.int() })).length(12),
  best_month: z.string().nullable(),
  top_products: z.array(z.strictObject({ product: z.string(), sales: z.string(), orders: z.int(), units: z.int() })),
  top_customers: z.array(z.strictObject({ customer: z.string(), sales: z.string(), orders: z.int() })),
});

export type SalesReport = z.infer<typeof salesReportSchema>;

/**
 * Turns the totals query's row into the report: all twelve months, with zero
 * for a month that had no sales, and the best month by sales. Money stays a
 * string from Postgres; the only comparison is to pick the best month, and
 * that never feeds back into a total.
 */
export function buildReport(year: number, totals: TotalsRow): SalesReport {
  const byMonth = new Map((totals.months ?? []).map((m) => [m.month, m]));
  const months = Array.from({ length: 12 }, (_, i) => {
    const month = `${year}-${String(i + 1).padStart(2, "0")}`;
    const found = byMonth.get(month);
    return { month, sales: found?.sales ?? "0.00", orders: found?.orders ?? 0 };
  });
  const best = months.reduce<(typeof months)[number] | null>((top, m) => (m.orders > 0 && (!top || Number(m.sales) > Number(top.sales)) ? m : top), null);
  return {
    year,
    total_sales: totals.total_sales,
    total_orders: totals.total_orders,
    total_units: totals.total_units,
    months,
    best_month: best?.month ?? null,
    top_products: totals.top_products ?? [],
    top_customers: totals.top_customers ?? [],
  };
}

/** The name a refusal carries (a NonRetryableError thrown on purpose), so it can be told from a crash. */
export const REFUSED = "ReportRefused";

/**
 * The words of a refusal, or null for any other error. Inside the step it is
 * a NonRetryableError named ReportRefused; once the step has failed,
 * Cloudflare hands run() a plain Error whose message starts "ReportRefused: ",
 * and instance.status() reports { name, message } the same way, so every
 * shape is recognised. Any other error gives null: its message may be a raw
 * database error, which never reaches the user.
 */
export function refusalReason(error: unknown): string | null {
  if (typeof error !== "object" || error === null) return null;
  const { name, message } = error as { name?: unknown; message?: unknown };
  if (typeof message !== "string") return null;
  if (name === REFUSED) return message;
  const prefix = `${REFUSED}: `;
  return message.startsWith(prefix) ? message.slice(prefix.length) : null;
}

/**
 * The approval event approve_report sends to a waiting run. Its type must
 * match the waitForEvent below exactly (letters, digits, - and _; no dots).
 */
export const APPROVAL_EVENT = "report-approved";

/**
 * How long a built report waits for an admin's approval: a working week plus
 * a weekend, so a report built on a Friday can still be approved the next
 * Friday. The longest Cloudflare allows is 365 days; past this the report
 * expires and a fresh one (with fresh numbers) is the right answer anyway.
 */
export const APPROVAL_TIMEOUT = "7 days";

/**
 * The event's payload: WHO approved (from the approver's verified token, put
 * there by approve_report) and the request that approved, for the logs. No
 * role travels: the publish step reads the approver's role again itself.
 */
export const approvalPayloadSchema = z.strictObject({
  approverId: tenantEnvelopeSchema.shape.userId,
  requestId: z.uuid(),
});

export type ApprovalPayload = z.infer<typeof approvalPayloadSchema>;
