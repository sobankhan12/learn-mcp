import { z } from "zod";
import { LINES, ORDERS_IN_RANGE } from "./questions";

/**
 * The query behind list_orders, and its page cursor.
 *
 * Why a cursor and not page numbers (OFFSET): OFFSET 200 makes Postgres read
 * and throw away 200 rows on every page, and if an order is added between two
 * calls, every later row shifts and the model sees one twice or misses one.
 * A cursor says "continue after this order": the next page starts where the
 * last one stopped, however many orders arrive meanwhile.
 *
 * Orders come newest first, by (order_date, order_id). Several orders can
 * share a date, so order_id (unique within a company) breaks the tie and every
 * order has exactly one place in the list.
 *
 * Parameters, in this order:
 *   $1 the caller's company (from the verified token), $2 from, $3 to (or NULL)
 *   $4 customer name pattern or NULL, $5 product name pattern or NULL
 *   $6 one order's number or NULL (step 15: an order.created event names it)
 *   $7 $8 the cursor's date and order_id, or NULL for the first page
 *   $9 how many rows to fetch (the page size plus one, to know if more exist)
 */
export const LIST_ORDERS_SQL = `
  SELECT o.order_id::text AS order_id,
         o.order_number,
         o.order_date::text AS order_date,
         cu.name AS customer,
         cu.city,
         count(*)::int AS products,
         sum(i.quantity)::int AS units,
         sum(i.quantity * i.unit_price)::float8 AS total
  FROM orders o
  JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
  ${LINES}
  WHERE ${ORDERS_IN_RANGE}
    AND ($4::text IS NULL OR cu.name ILIKE $4)
    AND ($5::text IS NULL OR EXISTS (
          SELECT 1
          FROM order_items pi
          JOIN products p ON p.org_id = pi.org_id AND p.product_id = pi.product_id
          WHERE pi.org_id = o.org_id AND pi.order_id = o.order_id AND p.name ILIKE $5))
    AND ($6::text IS NULL OR lower(o.order_number) = lower($6))
    AND ($7::date IS NULL OR (o.order_date, o.order_id) < ($7::date, $8::bigint))
  GROUP BY o.order_id, o.order_number, o.order_date, cu.name, cu.city
  ORDER BY o.order_date DESC, o.order_id DESC
  LIMIT $9`;

/**
 * How many orders match the filters in all (first page only). Same $1 to $6,
 * and the same joins, so it counts exactly the orders the pages will show.
 */
export const COUNT_ORDERS_SQL = `
  SELECT count(DISTINCT o.order_id)::int AS matching
  FROM orders o
  JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
  ${LINES}
  WHERE ${ORDERS_IN_RANGE}
    AND ($4::text IS NULL OR cu.name ILIKE $4)
    AND ($5::text IS NULL OR EXISTS (
          SELECT 1
          FROM order_items pi
          JOIN products p ON p.org_id = pi.org_id AND p.product_id = pi.product_id
          WHERE pi.org_id = o.org_id AND pi.order_id = o.order_id AND p.name ILIKE $5))
    AND ($6::text IS NULL OR lower(o.order_number) = lower($6))`;

export interface OrderFilters {
  from?: string | undefined;
  to?: string | undefined;
  customer?: string | undefined;
  product?: string | undefined;
  order_number?: string | undefined;
}

/**
 * What a cursor holds: where the last page stopped, and the filters it was
 * made for. The model treats it as an opaque string and passes it back.
 */
const cursorSchema = z.strictObject({
  v: z.literal(1),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  id: z.string().regex(/^\d{1,18}$/),
  filters: z.string().max(400),
});

/** The filters, written the same way every time, so two cursors can be compared. */
function filterKey(f: OrderFilters): string {
  return JSON.stringify([f.from ?? null, f.to ?? null, f.customer?.toLowerCase() ?? null, f.product?.toLowerCase() ?? null, f.order_number?.toLowerCase() ?? null]);
}

export function encodeCursor(last: { order_date: string; order_id: string }, filters: OrderFilters): string {
  const body = { v: 1, date: last.order_date, id: last.order_id, filters: filterKey(filters) };
  return Buffer.from(JSON.stringify(body)).toString("base64url");
}

export type DecodedCursor = { ok: true; date: string; id: string } | { ok: false; reason: string };

/**
 * Reads a cursor back. A cursor that was changed, or made for other filters,
 * is refused: continuing "after order X" under different filters would skip
 * or repeat orders without anyone noticing.
 *
 * A cursor only says where to continue. It can't widen what a caller sees,
 * because the query still filters on the caller's own company ($1), so a
 * cursor copied from another company's list just points at nothing.
 */
export function decodeCursor(cursor: string, filters: OrderFilters): DecodedCursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    return { ok: false, reason: "That cursor isn't one list_orders made. Call list_orders again without a cursor to start from the newest orders." };
  }
  const result = cursorSchema.safeParse(parsed);
  if (!result.success) {
    return { ok: false, reason: "That cursor isn't one list_orders made. Call list_orders again without a cursor to start from the newest orders." };
  }
  if (result.data.filters !== filterKey(filters)) {
    return {
      ok: false,
      reason:
        "That cursor belongs to a list with different filters. Pass the same from, to, customer, product and order_number as the call that returned it, or leave out the cursor to start a new list.",
    };
  }
  return { ok: true, date: result.data.date, id: result.data.id };
}
