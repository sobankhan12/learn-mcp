import type { ServerContext } from "@modelcontextprotocol/server";
import { forTenant, type TenantDb } from "../db/tenant";
import { recordOrderEvents } from "../events/outbox";
import { armSweep, publishSoon } from "../events/queue";
import { getTenant } from "../tenant/context";
import { tenantEnvelope } from "../tenant/keys";
import { notFound, type ToolErrorResult, toolError, withStorage } from "../tools/errors";
import type { CreatedOrder } from "../widgets/payloads";
import { FIND_CUSTOMER_SQL, FIND_ORDER_SQL, FIND_PRODUCTS_SQL, INSERT_LINES_SQL, INSERT_ORDER_SQL } from "./create-order";

/**
 * Saving an order, shared by create_order and submit_draft (step 11), so the
 * pricing, the company checks and "the order with all its lines, or nothing"
 * live in one place.
 */

/** Today's date in UTC, as YYYY-MM-DD. */
export const todayUtc = () => new Date().toISOString().slice(0, 10);

/** One day after today in UTC: the latest date an order may have (a user east of UTC is already a day ahead). */
export const latestAllowedDate = () => new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);

/** The message for an order date in the future, or null if it's fine. */
export function futureDateProblem(date: string): string | null {
  return date > latestAllowedDate() ? `order_date ${date} is in the future. Use today's date or an earlier one.` : null;
}

export interface OrderInput {
  order_number: string;
  customer: string;
  order_date?: string | undefined;
  lines: { product: string; quantity: number }[];
}

/**
 * What saveOrder returns. `duplicate` is true when nothing was saved because
 * the company already has an order with this number: submit_draft uses it to
 * spot a retry of an order that was saved before the draft could be cleared.
 */
export type SaveOrderResult = { ok: true; order: CreatedOrder; orderId?: string } | { ok: false; error: ToolErrorResult; duplicate?: true };

type Customer = { customer_id: string; name: string };
type Product = { product_id: string; name: string; list_price: string };

/** The one customer matching a name or email, or the error to return. */
export async function findCustomer(db: TenantDb, orgId: string, customer: string): Promise<{ ok: true; customer: Customer } | { ok: false; error: ToolErrorResult }> {
  const customers = (await db.query<Customer>(FIND_CUSTOMER_SQL, [orgId, customer])).rows;
  const [found] = customers;
  if (!found) return { ok: false, error: notFound("customer", customer) };
  if (customers.length > 1) return { ok: false, error: toolError(`More than one customer is called "${customer}". Use the customer's email instead.`) };
  return { ok: true, customer: found };
}

/**
 * The products by name (case ignored), locked FOR SHARE until the transaction
 * ends, or the error for the first name that doesn't exist in the company.
 */
export async function findProducts(
  db: TenantDb,
  orgId: string,
  names: string[],
): Promise<{ ok: true; byName: Map<string, Product> } | { ok: false; error: ToolErrorResult }> {
  const products = (await db.query<Product>(FIND_PRODUCTS_SQL, [orgId, names.map((n) => n.toLowerCase())])).rows;
  const byName = new Map(products.map((p) => [p.name.toLowerCase(), p]));
  const missing = names.find((n) => !byName.has(n.toLowerCase()));
  if (missing) return { ok: false, error: notFound("product", missing) };
  return { ok: true, byName };
}

/**
 * Records an order and its lines for the caller's company, in one forTenant
 * transaction: find the customer, lock and read the products' prices, insert
 * the order, insert the lines with those prices. If anything fails, the
 * transaction rolls back and nothing is saved.
 *
 * Step 15: the order's events (order.created, and sales.threshold_reached when
 * the month reaches its target) are written in that same transaction, and sent
 * to subscribers afterwards by a queue. Nobody's webhook is called here.
 */
export async function saveOrder(ctx: Pick<ServerContext, "http">, input: OrderInput): Promise<SaveOrderResult> {
  const date = input.order_date ?? todayUtc();
  const future = futureDateProblem(date);
  if (future) return { ok: false, error: toolError(future) };

  const tenant = tenantEnvelope(getTenant(ctx));
  // Before the transaction: a safety net, in case the send after it never happens.
  await armSweep(tenant);
  let events = 0;
  const result = await withStorage("create the order", () =>
    forTenant(ctx, async (db, { orgId }) => {
      const saved = await saveOrderIn(db, orgId, input);
      // Last in the transaction (src/events/outbox.ts says why). A throw here undoes the order too.
      if (saved.ok && saved.orderId) {
        const { orderId, order } = saved;
        events = await recordOrderEvents(db, tenant, { announce: [{ orderId, order }], dates: [order.order_date] });
      }
      return saved;
    }),
  );
  if (!result.ok) return result;
  // Only after the commit, so an order that was rolled back is never announced.
  if (events > 0) await publishSoon(tenant);
  return result.value;
}

/**
 * The same, on a transaction the caller already opened for `orgId` (step 12:
 * the import consumer saves an order and records its outcome in one
 * transaction). It never commits or rolls back; a thrown error is the
 * caller's to handle. A problem the user can fix comes back as an error
 * result, and nothing of this order is written then.
 */
export async function saveOrderIn(db: TenantDb, orgId: string, input: OrderInput): Promise<SaveOrderResult> {
  const { order_number, customer, lines } = input;
  const date = input.order_date ?? todayUtc();
  const future = futureDateProblem(date);
  if (future) return { ok: false, error: toolError(future) };

  // 1. The customer, by name or email.
  const found = await findCustomer(db, orgId, customer);
  if (!found.ok) return found;

  // 2. The products, locked so their prices can't change mid-order.
  const products = await findProducts(
    db,
    orgId,
    lines.map((l) => l.product),
  );
  if (!products.ok) return products;
  const { byName } = products;

  // 3. The order. No row back means the number is taken.
  const inserted = (await db.query<{ order_id: string }>(INSERT_ORDER_SQL, [orgId, order_number, found.customer.customer_id, date])).rows[0];
  if (!inserted) {
    return {
      ok: false,
      duplicate: true,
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

  const nameOf = new Map([...byName.values()].map((p) => [p.product_id, p.name]));
  const orderLines = saved.map((s) => {
    const unit = Number(s.unit_price);
    return { product: nameOf.get(s.product_id) ?? "", quantity: s.quantity, unit_price: unit, line_total: Math.round(unit * s.quantity * 100) / 100 };
  });
  const total = Math.round(orderLines.reduce((sum, l) => sum + l.line_total, 0) * 100) / 100;
  return { ok: true, orderId: inserted.order_id, order: { order_number, order_date: date, customer: found.customer.name, lines: orderLines, total } };
}

/**
 * An order already saved in the caller's company, as create_order returned
 * it, or null if there is none with that number. submit_draft reads it to
 * check that an order "already existing" is the very one this draft saved.
 */
export async function findOrder(ctx: Pick<ServerContext, "http">, orderNumber: string): Promise<CreatedOrder | null> {
  const rows = await forTenant(
    ctx,
    async (db, { orgId }) =>
      (
        await db.query<{ order_date: string; customer: string; product: string; quantity: number; unit_price: string }>(FIND_ORDER_SQL, [
          orgId,
          orderNumber,
        ])
      ).rows,
    { readOnly: true },
  );
  const [first] = rows;
  if (!first) return null;
  const lines = rows.map((r) => {
    const unit = Number(r.unit_price);
    return { product: r.product, quantity: r.quantity, unit_price: unit, line_total: Math.round(unit * r.quantity * 100) / 100 };
  });
  const total = Math.round(lines.reduce((sum, l) => sum + l.line_total, 0) * 100) / 100;
  return { order_number: orderNumber, order_date: first.order_date, customer: first.customer, lines, total };
}

/** A saved order as text for the model, one line per product. */
export function orderText(verb: string, order: CreatedOrder): string {
  return (
    `${verb} order ${order.order_number} for ${order.customer} on ${order.order_date}, total PKR ${order.total}:\n` +
    order.lines.map((l) => `- ${l.quantity} x ${l.product} at PKR ${l.unit_price} = PKR ${l.line_total}`).join("\n")
  );
}
