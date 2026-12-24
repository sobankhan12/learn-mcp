import { forTenant, type TenantDb } from "../db/tenant";
import type { TenantEnvelope } from "../tenant/keys";
import type { CreatedOrder } from "../widgets/payloads";
import { type EventData, type EventName, type EventOccurrence, eventData, isEventName } from "./definitions";

/**
 * The outbox (migration 0019): events are written here in the same transaction
 * as the order that caused them, and read from here by events/poll and by the
 * events queue.
 *
 * Every statement names org_id = $1 itself; row-level security is the second
 * guard, not the only one (test/query-org-filter.test.ts).
 */

// ---- Writing ----------------------------------------------------------------

/**
 * Locks the company's counter row until the transaction ends (creating it the
 * first time). From here on, this company's other orders wait their turn, so
 * event numbers follow the commits and a month's total can't change under us.
 */
export const LOCK_COUNTER_SQL = `
  INSERT INTO event_counters (org_id) VALUES ($1)
  ON CONFLICT (org_id) DO UPDATE SET last_seq = event_counters.last_seq`;

/**
 * Takes the next number and writes one event. If the event is already there
 * (the same dedupe key), nothing is written and no number is used.
 * $1 company, $2 name, $3 data, $4 dedupe key, $5 user, $6 request.
 */
export const INSERT_EVENT_SQL = `
  WITH next AS (
    UPDATE event_counters SET last_seq = last_seq + 1
    WHERE org_id = $1 AND NOT EXISTS (SELECT 1 FROM events WHERE org_id = $1 AND dedupe_key = $4)
    RETURNING last_seq
  )
  INSERT INTO events (org_id, seq, name, data, dedupe_key, actor_id, request_id)
  SELECT $1, next.last_seq, $2, $3::jsonb, $4, $5, $6::uuid FROM next`;

/**
 * Of the given months, those whose sales are at or above the company's monthly
 * target. A company with no target gets no rows. The target is the playbook's
 * monthly_sales_target (step 10), which admins set with update_company_playbook.
 * $1 company, $2 the first day of each month.
 */
export const MONTHS_AT_TARGET_SQL = `
  SELECT to_char(m.month, 'YYYY-MM') AS month, t.total::text AS total, p.monthly_sales_target::text AS target
  FROM company_playbooks p
  CROSS JOIN unnest($2::date[]) AS m(month)
  CROSS JOIN LATERAL (
    SELECT coalesce(sum(i.quantity * i.unit_price), 0) AS total
    FROM orders o
    JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
    WHERE o.org_id = $1 AND o.order_date >= m.month AND o.order_date < m.month + interval '1 month'
  ) t
  WHERE p.org_id = $1 AND p.monthly_sales_target IS NOT NULL AND t.total >= p.monthly_sales_target
  ORDER BY m.month`;

/** The orders a transaction has just saved. */
export interface SavedOrders {
  /** Each gets its own order.created event. Empty for a bulk import (500 orders would be 500 alerts). */
  announce: { orderId: string; order: CreatedOrder }[];
  /** Every saved order's date (YYYY-MM-DD): the months whose totals may have reached the target. */
  dates: string[];
}

/**
 * Writes the events for orders saved in THIS transaction. Call it last, after
 * every order and line is written: it locks the company's counter, and taking
 * that lock last is what keeps two orders from deadlocking.
 *
 * If it throws, the whole transaction rolls back, order included: an order is
 * never saved without its event. Returns how many events were written.
 */
export async function recordOrderEvents(db: TenantDb, tenant: TenantEnvelope, saved: SavedOrders): Promise<number> {
  if (saved.dates.length === 0) return 0;
  await db.query(LOCK_COUNTER_SQL, [tenant.orgId]);

  let written = 0;
  const write = async <N extends EventName>(name: N, key: string, data: EventData<N>) => {
    const values = [tenant.orgId, name, JSON.stringify(eventData(name, data)), `${name}:${key}`, tenant.userId, tenant.requestId];
    written += (await db.query(INSERT_EVENT_SQL, values)).rowCount ?? 0;
  };

  for (const { orderId, order } of saved.announce) {
    await write("order.created", orderId, { order_id: orderId, order_number: order.order_number, customer: order.customer, total: order.total });
  }

  // The month's total is read after the lock, in this transaction, so it
  // includes these orders and every order committed before them: two orders
  // crossing the target together can't both miss it, or both report it.
  const months = [...new Set(saved.dates.map((date) => `${date.slice(0, 7)}-01`))];
  const reached = (await db.query<{ month: string; total: string; target: string }>(MONTHS_AT_TARGET_SQL, [tenant.orgId, months])).rows;
  for (const { month, total, target } of reached) {
    await write("sales.threshold_reached", `${month}:${target}`, { month, total: Number(total), threshold: Number(target) });
  }
  return written;
}

// ---- Reading ----------------------------------------------------------------
// "ORDER BY events.seq", never "ORDER BY seq": these queries also return
// seq::text AS seq, and a bare name in ORDER BY means the returned TEXT, where
// 10 comes before 9 and a client could skip an event.

/** One stored event: what a client sees, plus its position and its envelope. */
export interface StoredEvent {
  seq: number;
  occurrence: EventOccurrence;
}

/** Older events are kept, but never replayed to a client. */
export const REPLAY_DAYS = 7;
const REPLAY_MS = REPLAY_DAYS * 24 * 60 * 60 * 1000;

/** The company's newest event number, or no row if it has none yet. $1 company. */
export const HEAD_SQL = "SELECT last_seq::text AS head FROM event_counters WHERE org_id = $1";

/** $1 company, $2 name (or NULL for every kind), $3 after this number, $4 up to this number, $5 not older than, $6 how many. */
export const EVENTS_AFTER_SQL = `
  SELECT seq::text AS seq, event_id, name, data, occurred_at
  FROM events
  WHERE org_id = $1 AND ($2::text IS NULL OR name = $2) AND seq > $3 AND seq <= $4 AND occurred_at >= $5
  ORDER BY events.seq
  LIMIT $6`;

/** The newest events, newest first. $1 company, $2 name or NULL, $3 up to this number, $4 not older than, $5 how many. */
export const NEWEST_SQL = `
  SELECT seq::text AS seq, event_id, name, data, occurred_at
  FROM events
  WHERE org_id = $1 AND ($2::text IS NULL OR name = $2) AND seq <= $3 AND occurred_at >= $4
  ORDER BY events.seq DESC
  LIMIT $5`;

/** Was anything skipped because it is too old? $1 company, $2 name or NULL, $3 after this number, $4 the oldest time served. */
export const SKIPPED_SQL = `
  SELECT 1 AS skipped FROM events
  WHERE org_id = $1 AND ($2::text IS NULL OR name = $2) AND seq > $3 AND occurred_at < $4
  LIMIT 1`;

/** $1 company, $2 number. */
export const EVENT_SQL = `
  SELECT seq::text AS seq, event_id, name, data, occurred_at
  FROM events WHERE org_id = $1 AND seq = $2`;

/** The next events the queue still has to hand out, oldest first. $1 company, $2 how many. */
export const UNPUBLISHED_SQL = `
  SELECT seq::text AS seq, name, request_id
  FROM events WHERE org_id = $1 AND published_at IS NULL
  ORDER BY events.seq LIMIT $2`;

const MARK_PUBLISHED_SQL = "UPDATE events SET published_at = now() WHERE org_id = $1 AND seq = ANY($2::bigint[]) AND published_at IS NULL";

interface EventRow {
  seq: string;
  event_id: string;
  name: string;
  data: never;
  occurred_at: Date;
}

/** A row as clients see it. The data is checked again, so a row written by hand can't send something undocumented. */
function toStored(row: EventRow): StoredEvent {
  if (!isEventName(row.name)) throw new Error(`Unknown event name in the outbox: ${row.name}`);
  const occurrence = { eventId: row.event_id, name: row.name, timestamp: new Date(row.occurred_at).toISOString(), data: eventData(row.name, row.data) };
  return { seq: Number(row.seq), occurrence: occurrence as EventOccurrence };
}

export async function headOf(db: TenantDb, orgId: string): Promise<number> {
  return Number((await db.query<{ head: string }>(HEAD_SQL, [orgId])).rows[0]?.head ?? 0);
}

/** Where to read from. `after` null means "from now". */
export interface Position {
  after: number | null;
  /** Skip events older than this many milliseconds. */
  maxAgeMs?: number | undefined;
}

export interface Page {
  events: StoredEvent[];
  /** The bookmark to continue from. */
  next: number;
  hasMore: boolean;
  /** True when events after the caller's bookmark were skipped, or the bookmark isn't one we could have given. */
  truncated: boolean;
}

/** One page of one kind of event (or, with null, of every kind), oldest first. */
export async function readEvents(db: TenantDb, orgId: string, name: EventName | null, from: Position, limit: number): Promise<Page> {
  // The head is read first and the page stops at it. Numbers follow the
  // commits, so everything up to the head is visible and nothing can appear
  // behind the bookmark later.
  const head = await headOf(db, orgId);
  if (from.after === null) return { events: [], next: head, hasMore: false, truncated: false };
  // A number we haven't reached: a bookmark from another company or database.
  if (from.after > head) return { events: [], next: head, hasMore: false, truncated: true };

  const oldest = new Date(Date.now() - Math.min(from.maxAgeMs ?? REPLAY_MS, REPLAY_MS));
  const rows = (await db.query<EventRow>(EVENTS_AFTER_SQL, [orgId, name, from.after, head, oldest, limit + 1])).rows;
  const truncated = (await db.query(SKIPPED_SQL, [orgId, name, from.after, oldest])).rows.length > 0;
  const hasMore = rows.length > limit;
  const events = rows.slice(0, limit).map(toStored);
  return { events, next: hasMore ? events[events.length - 1]!.seq : head, hasMore, truncated };
}

/** The newest events up to a number, oldest first, for list_recent_events without a cursor. */
export async function readNewest(db: TenantDb, orgId: string, name: EventName | null, head: number, limit: number): Promise<StoredEvent[]> {
  const rows = (await db.query<EventRow>(NEWEST_SQL, [orgId, name, head, new Date(Date.now() - REPLAY_MS), limit])).rows;
  return rows.reverse().map(toStored);
}

export async function readEvent(db: TenantDb, orgId: string, seq: number): Promise<StoredEvent | null> {
  const row = (await db.query<EventRow>(EVENT_SQL, [orgId, seq])).rows[0];
  return row ? toStored(row) : null;
}

export interface UnpublishedEvent {
  seq: number;
  name: string;
  requestId: string;
}

type Ctx = Parameters<typeof forTenant>[0];

export function readUnpublished(ctx: Ctx, limit: number): Promise<UnpublishedEvent[]> {
  return forTenant(
    ctx,
    async (db, { orgId }) =>
      (await db.query<{ seq: string; name: string; request_id: string }>(UNPUBLISHED_SQL, [orgId, limit])).rows.map((r) => ({
        seq: Number(r.seq),
        name: r.name,
        requestId: r.request_id,
      })),
    { readOnly: true },
  );
}

export async function markPublished(ctx: Ctx, seqs: number[]): Promise<void> {
  await forTenant(ctx, (db, { orgId }) => db.query(MARK_PUBLISHED_SQL, [orgId, seqs]));
}
