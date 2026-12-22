import type { TenantDb } from "../db/tenant";
import { REPORT_STATUSES } from "../widgets/payloads";

/**
 * The SQL behind the year-end sales report (step 13, migration 0015,
 * WORKFLOWS.md). Every statement names org_id = $1 itself; row-level
 * security is the second guard, not the only one.
 *
 * The Workflow (src/reports/workflow.ts) runs each of these inside one of its
 * steps, on a transaction opened by forTenant. Each step is written so that
 * running it twice leaves the database exactly as running it once.
 */

/** Orders per page. Small, so one page's SQL and the step around it stay well inside the free plan's 10 ms of CPU per step. */
export const PAGE_SIZE = 200;
/** At most this many pages (10,000 orders) in one report, so a run stays far below the free plan's step limit. */
export const MAX_PAGES = 50;
/** How many products and customers the report lists. */
export const TOP_N = 10;

// ---- Step "register" -----------------------------------------------------

/**
 * The report's row, keyed by the Workflow instance's ID. ON CONFLICT DO
 * NOTHING: if start_sales_report (prompt 4) already wrote it, or this step
 * is running a second time, the row is left as it is.
 */
export const REGISTER_REPORT_SQL = `
  INSERT INTO sales_reports (org_id, report_id, started_by, year)
  VALUES ($1, $2, $3, $4)
  ON CONFLICT (org_id, report_id) DO NOTHING
`;

/** The report as saved: whose it is, its year and where it got to. $1 company, $2 report. */
export const FIND_REPORT_SQL = `
  SELECT started_by, year, last_year, status
  FROM sales_reports
  WHERE org_id = $1 AND report_id = $2
`;

// ---- Progress, written by every step --------------------------------------

/**
 * Which step is running, and how many pages are done. Only a running report
 * moves: once it is saved, failed or refused, a late or repeated step can't
 * turn it back. NULL leaves a number as it is.
 */
export const SET_PROGRESS_SQL = `
  UPDATE sales_reports
  SET current_step = $3,
      pages_total = COALESCE($4::integer, pages_total),
      pages_done = COALESCE($5::integer, pages_done),
      updated_at = now()
  WHERE org_id = $1 AND report_id = $2 AND status = 'running'
`;

// ---- Step "plan-pages" ---------------------------------------------------

/**
 * How many orders the period has, and the highest order ID among them. The
 * pages read only orders up to that ID, so an order saved while the report is
 * being built can't push a page past its end: the report is a snapshot of the
 * period as it was when planning ran. $1 company, $2 first year, $3 last year
 * (step 14; NULL for a one-year report).
 */
export const PLAN_PAGES_SQL = `
  SELECT count(*)::int AS orders, COALESCE(max(order_id), 0)::text AS max_order_id
  FROM orders
  WHERE org_id = $1
    AND order_date >= make_date($2::integer, 1, 1)
    AND order_date < make_date(COALESCE($3::integer, $2::integer) + 1, 1, 1)
`;

// ---- Step "read-page-N" ---------------------------------------------------

/** A retried page first removes whatever an earlier attempt of the same page wrote. */
export const DELETE_PAGE_PARTS_SQL = `
  DELETE FROM sales_report_parts
  WHERE org_id = $1 AND report_id = $2 AND page_no = $3
`;

/**
 * Reads one page of orders and saves its partial totals, in one statement.
 *
 *   $1 company  $2 report  $3 first year  $4 page number
 *   $5 the last order ID of the previous page (0 for page 1)
 *   $6 the highest order ID planned (the snapshot)  $7 the page size
 *   $8 the last year (step 14; NULL for a one-year report)
 *
 * Keyset paging (order_id > $5), never OFFSET: the page is fixed by the cursor
 * the previous step saved, so a retry reads exactly the same orders. The sums
 * are done here, in Postgres, as exact numerics: the Workflow never adds money
 * in JavaScript, and its step uses almost no CPU. Only the count and the new
 * cursor come back; the totals go to sales_report_parts.
 */
export const READ_PAGE_SQL = `
  WITH page AS (
    SELECT o.order_id, o.customer_id, to_char(o.order_date, 'YYYY-MM') AS month
    FROM orders o
    WHERE o.org_id = $1
      AND o.order_date >= make_date($3::integer, 1, 1)
      AND o.order_date < make_date(COALESCE($8::integer, $3::integer) + 1, 1, 1)
      AND o.order_id > $5::bigint
      AND o.order_id <= $6::bigint
    ORDER BY o.order_id
    LIMIT $7
  ),
  lines AS (
    SELECT p.order_id, i.product_id, i.quantity, i.quantity * i.unit_price AS amount
    FROM page p
    JOIN order_items i ON i.org_id = $1 AND i.order_id = p.order_id
  ),
  per_order AS (
    SELECT p.order_id, p.customer_id, p.month,
           COALESCE(sum(l.amount), 0) AS amount, COALESCE(sum(l.quantity), 0) AS units
    FROM page p
    LEFT JOIN lines l ON l.order_id = p.order_id
    GROUP BY p.order_id, p.customer_id, p.month
  ),
  parts AS (
    SELECT 'month' AS dimension, month AS item_key, sum(amount) AS sales, count(*) AS orders, sum(units) AS units
    FROM per_order GROUP BY month
    UNION ALL
    SELECT 'customer', customer_id::text, sum(amount), count(*), sum(units)
    FROM per_order GROUP BY customer_id
    UNION ALL
    SELECT 'product', product_id::text, sum(amount), count(DISTINCT order_id), sum(quantity)
    FROM lines GROUP BY product_id
  ),
  saved AS (
    INSERT INTO sales_report_parts (org_id, report_id, page_no, dimension, item_key, sales, orders, units)
    SELECT $1, $2::uuid, $4::integer, dimension, item_key, sales, orders, units FROM parts
  )
  SELECT count(*)::int AS orders, max(order_id)::text AS last_order_id
  FROM page
`;

// ---- Step "compute-totals" ------------------------------------------------

/**
 * Merges every page's parts into the report: the year's totals, sales by
 * month, and the top products and customers by sales, with their names.
 * Each order is in exactly one page, so adding the pages' order counts is
 * exact. $1 company, $2 report, $3 how many products and customers.
 *
 * Months with no sales are filled in by the caller (src/reports/totals.ts),
 * so a company with no data gets back nothing here, not twelve zero rows.
 */
export const COMPUTE_TOTALS_SQL = `
  WITH parts AS (
    SELECT dimension, item_key, sum(sales) AS sales, sum(orders)::int AS orders, sum(units)::int AS units
    FROM sales_report_parts
    WHERE org_id = $1 AND report_id = $2
    GROUP BY dimension, item_key
  )
  SELECT
    (SELECT COALESCE(sum(sales), 0)::text FROM parts WHERE dimension = 'month') AS total_sales,
    (SELECT COALESCE(sum(orders), 0)::int FROM parts WHERE dimension = 'month') AS total_orders,
    (SELECT COALESCE(sum(units), 0)::int FROM parts WHERE dimension = 'month') AS total_units,
    (SELECT jsonb_agg(jsonb_build_object('month', item_key, 'sales', sales::text, 'orders', orders) ORDER BY item_key)
       FROM parts WHERE dimension = 'month') AS months,
    (SELECT jsonb_agg(jsonb_build_object('product', name, 'sales', sales::text, 'orders', orders, 'units', units) ORDER BY sales DESC, name)
       FROM (SELECT pr.name, p.sales, p.orders, p.units
             FROM parts p
             JOIN products pr ON pr.org_id = $1 AND pr.product_id::text = p.item_key
             WHERE p.dimension = 'product'
             ORDER BY p.sales DESC, pr.name
             LIMIT $3) t) AS top_products,
    (SELECT jsonb_agg(jsonb_build_object('customer', name, 'sales', sales::text, 'orders', orders) ORDER BY sales DESC, name)
       FROM (SELECT c.name, p.sales, p.orders
             FROM parts p
             JOIN customers c ON c.org_id = $1 AND c.customer_id::text = p.item_key
             WHERE p.dimension = 'customer'
             ORDER BY p.sales DESC, c.name
             LIMIT $3) t) AS top_customers
`;

// ---- Step "save-report" ---------------------------------------------------

/**
 * Saves the finished report and moves it on to waiting for approval. Only a
 * running report is saved, so running this a second time changes nothing.
 */
export const SAVE_REPORT_SQL = `
  UPDATE sales_reports
  SET report = $3::jsonb, status = 'awaiting_approval', current_step = 'wait-for-approval', updated_at = now()
  WHERE org_id = $1 AND report_id = $2 AND status = 'running'
`;

/** The parts are scratch space: once the report is saved they go. Deleting rows already gone does nothing. */
export const DELETE_PARTS_SQL = `
  DELETE FROM sales_report_parts
  WHERE org_id = $1 AND report_id = $2
`;

// ---- When a step fails for good -------------------------------------------

/**
 * Records which step failed and why, in words for the user. Only a report
 * still in progress can fail: running, or waiting for approval (the publish
 * step can fail too). A finished report is never turned back.
 */
export const MARK_FAILED_SQL = `
  UPDATE sales_reports
  SET status = 'failed', current_step = $3, reason = $4, updated_at = now()
  WHERE org_id = $1 AND report_id = $2 AND status IN ('running', 'needs_confirmation', 'awaiting_approval')
`;

// ---- Confirming a long report, and cancelling (step 14) --------------------

/**
 * A report of more than 12 months stops after plan-pages and waits for the
 * user to confirm its size: the task's input_required. Only a running report
 * moves, so a repeated step changes nothing. $3 the orders it would read.
 */
export const ASK_CONFIRMATION_SQL = `
  UPDATE sales_reports
  SET status = 'needs_confirmation', current_step = 'confirm-size', planned_orders = $3, updated_at = now()
  WHERE org_id = $1 AND report_id = $2 AND status = 'running'
`;

/** The user confirmed: the report runs on. Only a report still waiting moves. */
export const CONFIRMED_SQL = `
  UPDATE sales_reports
  SET status = 'running', current_step = 'confirmed', updated_at = now()
  WHERE org_id = $1 AND report_id = $2 AND status = 'needs_confirmation'
`;

/**
 * Cancels a report that isn't built yet, with the reason. A report that is
 * already built (or ended another way) is left as it is, so a late cancel
 * can't undo a finished report, and cancelling twice changes nothing.
 * $3 the step it stopped at, $4 the reason.
 */
export const CANCEL_REPORT_SQL = `
  UPDATE sales_reports
  SET status = 'cancelled', current_step = $3, reason = $4, updated_at = now()
  WHERE org_id = $1 AND report_id = $2 AND status IN ('running', 'needs_confirmation')
`;

// ---- Typed helpers, used on forTenant's transaction -----------------------

export interface SavedReport {
  started_by: string;
  year: number;
  last_year: number | null;
  status: string;
}

export async function registerReport(db: TenantDb, orgId: string, reportId: string, startedBy: string, year: number): Promise<SavedReport | null> {
  await db.query(REGISTER_REPORT_SQL, [orgId, reportId, startedBy, year]);
  const { rows } = await db.query<SavedReport>(FIND_REPORT_SQL, [orgId, reportId]);
  return rows[0] ?? null;
}

export async function setProgress(
  db: TenantDb,
  orgId: string,
  reportId: string,
  step: string,
  pages: { total?: number; done?: number } = {},
): Promise<void> {
  await db.query(SET_PROGRESS_SQL, [orgId, reportId, step, pages.total ?? null, pages.done ?? null]);
}

export async function planPages(db: TenantDb, orgId: string, year: number, lastYear: number | null = null): Promise<{ orders: number; maxOrderId: string }> {
  const { rows } = await db.query<{ orders: number; max_order_id: string }>(PLAN_PAGES_SQL, [orgId, year, lastYear]);
  return { orders: rows[0]?.orders ?? 0, maxOrderId: rows[0]?.max_order_id ?? "0" };
}

export interface PageInput {
  reportId: string;
  year: number;
  /** Step 14: the last year of a report over several years. */
  lastYear?: number | null;
  pageNo: number;
  afterOrderId: string;
  maxOrderId: string;
}

/**
 * Replaces one page's parts: delete what an earlier attempt wrote, then read
 * and save the page. pageSize is only ever changed by the tests, to read the
 * demo data in many small pages.
 */
export async function readPage(db: TenantDb, orgId: string, page: PageInput, pageSize = PAGE_SIZE): Promise<{ orders: number; lastOrderId: string | null }> {
  await db.query(DELETE_PAGE_PARTS_SQL, [orgId, page.reportId, page.pageNo]);
  const { rows } = await db.query<{ orders: number; last_order_id: string | null }>(READ_PAGE_SQL, [
    orgId,
    page.reportId,
    page.year,
    page.pageNo,
    page.afterOrderId,
    page.maxOrderId,
    pageSize,
    page.lastYear ?? null,
  ]);
  return { orders: rows[0]?.orders ?? 0, lastOrderId: rows[0]?.last_order_id ?? null };
}

export interface TotalsRow {
  total_sales: string;
  total_orders: number;
  total_units: number;
  months: { month: string; sales: string; orders: number }[] | null;
  top_products: { product: string; sales: string; orders: number; units: number }[] | null;
  top_customers: { customer: string; sales: string; orders: number }[] | null;
}

export async function computeTotals(db: TenantDb, orgId: string, reportId: string): Promise<TotalsRow> {
  const { rows } = await db.query<TotalsRow>(COMPUTE_TOTALS_SQL, [orgId, reportId, TOP_N]);
  const row = rows[0];
  if (!row) throw new Error("The totals query returned no row.");
  return row;
}

/** Saves the report and clears its parts, on one transaction. */
export async function saveReport(db: TenantDb, orgId: string, reportId: string, report: unknown): Promise<void> {
  await db.query(SAVE_REPORT_SQL, [orgId, reportId, JSON.stringify(report)]);
  await db.query(DELETE_PARTS_SQL, [orgId, reportId]);
}

export async function askConfirmation(db: TenantDb, orgId: string, reportId: string, plannedOrders: number): Promise<void> {
  await db.query(ASK_CONFIRMATION_SQL, [orgId, reportId, plannedOrders]);
}

export async function markConfirmed(db: TenantDb, orgId: string, reportId: string): Promise<void> {
  await db.query(CONFIRMED_SQL, [orgId, reportId]);
}

/** Cancels; returns false if the report was already built or ended (nothing changed). */
export async function cancelReport(db: TenantDb, orgId: string, reportId: string, step: string, reason: string): Promise<boolean> {
  return ((await db.query(CANCEL_REPORT_SQL, [orgId, reportId, step.slice(0, 64), reason.slice(0, 500)])).rowCount ?? 0) === 1;
}

export async function markFailed(db: TenantDb, orgId: string, reportId: string, step: string, reason: string): Promise<void> {
  await db.query(MARK_FAILED_SQL, [orgId, reportId, step.slice(0, 64), reason.slice(0, 500)]);
}

// ---- start_sales_report and get_report_status (step 13, prompt 4) ---------

/** The company's report for this year that is still being built, if any. $1 company, $2 year. */
export const FIND_RUNNING_REPORT_SQL = `
  SELECT report_id::text AS report_id
  FROM sales_reports
  WHERE org_id = $1 AND year = $2 AND status IN ('running', 'needs_confirmation')
`;

/**
 * The tool writes the row before it creates the Workflow instance, so
 * get_report_status finds the report from the first moment, and the
 * Workflow's register step finds it there (ON CONFLICT DO NOTHING). A plain
 * INSERT: the index of migration 0016 refuses a second running report for
 * the same year.
 */
export const INSERT_REPORT_SQL = `
  INSERT INTO sales_reports (org_id, report_id, started_by, year, last_year)
  VALUES ($1, $2, $3, $4, $5)
`;

/**
 * One report of this company: the one asked for ($3), or, when $3 is null,
 * the signed-in user's most recent ($2). Any member of the company may look
 * up a report by its ID (an admin must, to approve it); another company's ID
 * finds nothing, here and under row-level security.
 */
export const REPORT_STATUS_SQL = `
  SELECT report_id::text AS report_id, started_by, year, last_year, planned_orders, status, current_step, pages_done, pages_total, report, reason,
         to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at,
         to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at,
         to_char(published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS published_at
  FROM sales_reports
  WHERE org_id = $1
    AND CASE WHEN $3::uuid IS NULL THEN started_by = $2 ELSE report_id = $3::uuid END
  ORDER BY created_at DESC
  LIMIT 1
`;

export async function findRunningReport(db: TenantDb, orgId: string, year: number): Promise<string | null> {
  return (await db.query<{ report_id: string }>(FIND_RUNNING_REPORT_SQL, [orgId, year])).rows[0]?.report_id ?? null;
}

export async function insertReport(db: TenantDb, orgId: string, reportId: string, startedBy: string, year: number, lastYear: number | null = null): Promise<void> {
  await db.query(INSERT_REPORT_SQL, [orgId, reportId, startedBy, year, lastYear]);
}

// One list, shared with the tool output and the TaskStatus widget (payloads.ts imports only Zod).
export { REPORT_STATUSES };
export type ReportRowStatus = (typeof REPORT_STATUSES)[number];

export interface ReportStatusRow {
  report_id: string;
  started_by: string;
  year: number;
  /** Step 14: the last year of a report over several years, or null. */
  last_year: number | null;
  /** Step 14: the orders plan-pages counted, set when a long report asks for confirmation. */
  planned_orders: number | null;
  status: ReportRowStatus;
  current_step: string;
  pages_done: number;
  pages_total: number | null;
  report: unknown;
  reason: string | null;
  created_at: string;
  updated_at: string;
  published_at: string | null;
}

export async function reportStatus(db: TenantDb, orgId: string, userId: string, reportId: string | null): Promise<ReportStatusRow | null> {
  return (await db.query<ReportStatusRow>(REPORT_STATUS_SQL, [orgId, userId, reportId])).rows[0] ?? null;
}

// ---- Approval and publishing (step 13, prompt 5) ---------------------------

/**
 * Publishes a report an admin approved. Only a report still awaiting approval
 * moves, so a retried publish step (or a late second approval) changes nothing.
 * $3 the approver's user ID.
 */
export const PUBLISH_REPORT_SQL = `
  UPDATE sales_reports
  SET status = 'published', approved_by = $3, published_at = now(), current_step = 'publish', reason = NULL, updated_at = now()
  WHERE org_id = $1 AND report_id = $2 AND status = 'awaiting_approval'
`;

/** Ends a report that may no longer be published (refused) or that nobody approved in time (expired), with the reason. */
export const CLOSE_REPORT_SQL = `
  UPDATE sales_reports
  SET status = $3, current_step = $4, reason = $5, updated_at = now()
  WHERE org_id = $1 AND report_id = $2 AND status = 'awaiting_approval'
`;

/** The report's status now, to answer truthfully when an UPDATE above found nothing to change. */
export const REPORT_STATE_SQL = `
  SELECT status, reason FROM sales_reports WHERE org_id = $1 AND report_id = $2
`;

/** Publishes; returns false if the report was no longer awaiting approval. */
export async function publishReport(db: TenantDb, orgId: string, reportId: string, approverId: string): Promise<boolean> {
  return ((await db.query(PUBLISH_REPORT_SQL, [orgId, reportId, approverId])).rowCount ?? 0) === 1;
}

export async function closeReport(db: TenantDb, orgId: string, reportId: string, status: "refused" | "expired", step: string, reason: string): Promise<void> {
  await db.query(CLOSE_REPORT_SQL, [orgId, reportId, status, step, reason.slice(0, 500)]);
}

export async function reportState(db: TenantDb, orgId: string, reportId: string): Promise<{ status: string; reason: string | null } | null> {
  return (await db.query<{ status: string; reason: string | null }>(REPORT_STATE_SQL, [orgId, reportId])).rows[0] ?? null;
}
