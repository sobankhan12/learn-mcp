import type { TenantDb } from "../db/tenant";
import type { FailedItem } from "../imports/plan";

/**
 * The SQL behind bulk imports (step 12, migration 0014). Every statement names
 * org_id = $1 itself; row-level security is the second guard, not the only one.
 */

export const INSERT_IMPORT_SQL = `
  INSERT INTO imports (org_id, import_id, started_by, total_items, total_lines, batches)
  VALUES ($1, $2, $3, $4, $5, $6)
`;

/**
 * Items recorded as failed: before queueing (they failed the CSV checks), or
 * because their message could not be sent. ON CONFLICT DO NOTHING keeps an
 * item that already has an outcome as it is.
 */
export const INSERT_FAILED_ITEMS_SQL = `
  INSERT INTO import_items (org_id, import_id, item, order_number, csv_lines, outcome, reason)
  SELECT $1, $2, f.item, f.order_number, f.csv_lines, 'failed', f.reason
  FROM jsonb_to_recordset($3::jsonb) AS f(item integer, order_number text, csv_lines text, reason text)
  ON CONFLICT (org_id, import_id, item) DO NOTHING
`;

export interface NewImport {
  importId: string;
  startedBy: string;
  totalItems: number;
  totalLines: number;
  batches: number;
}

/** Records a new import and the items that already failed, on the caller's transaction. */
export async function recordImport(db: TenantDb, orgId: string, run: NewImport, failed: FailedItem[]): Promise<void> {
  await db.query(INSERT_IMPORT_SQL, [orgId, run.importId, run.startedBy, run.totalItems, run.totalLines, run.batches]);
  await recordFailedItems(db, orgId, run.importId, failed);
}

/** Records items as failed, in one statement (at most 500 rows). */
export async function recordFailedItems(db: TenantDb, orgId: string, importId: string, failed: FailedItem[]): Promise<void> {
  if (failed.length === 0) return;
  await db.query(INSERT_FAILED_ITEMS_SQL, [orgId, importId, JSON.stringify(failed)]);
}

// ---- The consumer (step 12, prompt 5) ------------------------------------

/** The import a message belongs to, if it is this company's and this user's. $1 company, $2 import, $3 user. */
export const FIND_IMPORT_SQL = `
  SELECT status, stop_reason
  FROM imports
  WHERE org_id = $1 AND import_id = $2 AND started_by = $3
`;

/**
 * Claims one item for this delivery: the idempotency key. A row back means
 * this delivery is the first to reach the item and must save its order; no
 * row back means an earlier delivery already settled it (or is settling it
 * right now, in which case this statement waits for that transaction, then
 * returns nothing). It is written as 'done' and corrected below if the order
 * fails, all inside the same transaction.
 */
export const CLAIM_ITEM_SQL = `
  INSERT INTO import_items (org_id, import_id, item, order_number, csv_lines, outcome)
  VALUES ($1, $2, $3, $4, $5, 'done')
  ON CONFLICT (org_id, import_id, item) DO NOTHING
  RETURNING item
`;

/** The saved order's ID on a claimed item. */
export const ITEM_DONE_SQL = `
  UPDATE import_items SET order_id = $4::bigint
  WHERE org_id = $1 AND import_id = $2 AND item = $3
`;

/** A claimed item whose order could not be saved, with the reason. */
export const ITEM_FAILED_SQL = `
  UPDATE import_items SET outcome = 'failed', reason = $4, order_id = NULL
  WHERE org_id = $1 AND import_id = $2 AND item = $3
`;

/** Stops an import, once, with the reason. $4 is the user who started it. */
export const STOP_IMPORT_SQL = `
  UPDATE imports SET status = 'stopped', stop_reason = $3
  WHERE org_id = $1 AND import_id = $2 AND started_by = $4 AND status = 'queued'
`;

export type ImportOwner = { status: "queued" | "stopped"; stop_reason: string | null } | null;

/** The import, if it belongs to this company and was started by this user. */
export async function findImport(db: TenantDb, orgId: string, importId: string, userId: string): Promise<ImportOwner> {
  return (await db.query<{ status: "queued" | "stopped"; stop_reason: string | null }>(FIND_IMPORT_SQL, [orgId, importId, userId])).rows[0] ?? null;
}

/** Claims an item; true means "save its order now", false means "already settled". */
export async function claimItem(db: TenantDb, orgId: string, importId: string, item: { item: number; order_number: string; csv_lines: string }): Promise<boolean> {
  const rows = (await db.query(CLAIM_ITEM_SQL, [orgId, importId, item.item, item.order_number, item.csv_lines])).rows;
  return rows.length === 1;
}

export async function settleItem(db: TenantDb, orgId: string, importId: string, item: number, outcome: { orderId: string } | { reason: string }): Promise<void> {
  if ("orderId" in outcome) await db.query(ITEM_DONE_SQL, [orgId, importId, item, outcome.orderId]);
  else await db.query(ITEM_FAILED_SQL, [orgId, importId, item, outcome.reason.slice(0, 500)]);
}

export async function stopImport(db: TenantDb, orgId: string, importId: string, userId: string, reason: string): Promise<void> {
  await db.query(STOP_IMPORT_SQL, [orgId, importId, reason.slice(0, 500), userId]);
}

// ---- get_import_status (step 12, prompt 6) --------------------------------

/**
 * One import of this user in this company, with its counts: the one asked
 * for ($3), or the user's most recent when $3 is null. $1 company, $2 user.
 * Done and failed are counted from import_items; pending is what's left.
 */
export const IMPORT_STATUS_SQL = `
  SELECT i.import_id::text AS import_id, i.status, i.stop_reason, i.total_items, i.total_lines, i.batches,
         to_char(i.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at,
         count(it.item) FILTER (WHERE it.outcome = 'done')::int AS done,
         count(it.item) FILTER (WHERE it.outcome = 'failed')::int AS failed
  FROM imports i
  LEFT JOIN import_items it ON it.org_id = i.org_id AND it.import_id = i.import_id
  WHERE i.org_id = $1 AND i.started_by = $2 AND ($3::uuid IS NULL OR i.import_id = $3::uuid)
  GROUP BY i.import_id
  ORDER BY i.created_at DESC
  LIMIT 1
`;

/** The first failed orders of an import, in CSV order. $1 company, $2 import, $3 how many. */
export const IMPORT_FAILURES_SQL = `
  SELECT item, order_number, csv_lines, reason
  FROM import_items
  WHERE org_id = $1 AND import_id = $2::uuid AND outcome = 'failed'
  ORDER BY item
  LIMIT $3
`;

/**
 * The failures grouped by reason, most common first, for an import with many.
 * Reasons that name an order or a customer differ order by order, so they are
 * grouped by their first sentence. $1 company, $2 import, $3 how many groups.
 */
export const IMPORT_FAILURE_REASONS_SQL = `
  SELECT split_part(coalesce(reason, 'No reason recorded.'), '. ', 1) AS reason, count(*)::int AS orders
  FROM import_items
  WHERE org_id = $1 AND import_id = $2::uuid AND outcome = 'failed'
  GROUP BY 1
  ORDER BY orders DESC, reason
  LIMIT $3
`;

export interface ImportStatusRow {
  import_id: string;
  status: "queued" | "stopped";
  stop_reason: string | null;
  total_items: number;
  total_lines: number;
  batches: number;
  created_at: string;
  done: number;
  failed: number;
}

export async function importStatus(db: TenantDb, orgId: string, userId: string, importId: string | null): Promise<ImportStatusRow | null> {
  return (await db.query<ImportStatusRow>(IMPORT_STATUS_SQL, [orgId, userId, importId])).rows[0] ?? null;
}

export async function importFailures(db: TenantDb, orgId: string, importId: string, limit: number) {
  return (await db.query<{ item: number; order_number: string; csv_lines: string; reason: string | null }>(IMPORT_FAILURES_SQL, [orgId, importId, limit])).rows;
}

export async function importFailureReasons(db: TenantDb, orgId: string, importId: string, limit: number) {
  return (await db.query<{ reason: string; orders: number }>(IMPORT_FAILURE_REASONS_SQL, [orgId, importId, limit])).rows;
}
