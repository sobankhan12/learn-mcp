import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { OrderFiltersInput, OrderRow, OrdersPage } from "../../src/widgets/payloads";
import { formatCount, formatDate, formatPkr, textOf } from "../shared/format";
import "../shared/theme.css";
import { type ToolResult, useStockroomApp } from "../shared/use-stockroom-app";
import "./orders-table.css";

/**
 * OrdersTable: shows a list_orders result as a table in the chat.
 *
 * The data comes only from the tool result the host passes in
 * (structuredContent, checked against the same Zod schema on the server).
 * "Show more" calls list_orders again through the host with the same filters
 * and next_cursor, so the next page runs with the user's own token and the
 * same company checks as any other call.
 */

// Each page is at most 50 small rows (about 7 KB). Stop at 200 rows in the
// widget: past that, a narrower question answers better than scrolling.
const MAX_ROWS = 200;

/** The page in a tool result, or null if it isn't one (an error, or a host that cut the result short). */
function pageOf(result: ToolResult | null): OrdersPage | null {
  const page = result?.structuredContent as Partial<OrdersPage> | undefined;
  if (!page || !Array.isArray(page.orders)) return null;
  return { orders: page.orders, next_cursor: page.next_cursor ?? null, total_matching: page.total_matching ?? null };
}

/** Only the filters list_orders accepts; the cursor is bound to exactly these. */
function filtersOf(input: Record<string, unknown> | null): OrderFiltersInput {
  const filters: OrderFiltersInput = {};
  for (const key of ["from", "to", "customer", "product", "order_number"] as const) {
    const value = input?.[key];
    if (typeof value === "string" && value !== "") filters[key] = value;
  }
  if (typeof input?.limit === "number") filters.limit = input.limit;
  return filters;
}

function describeFilters(filters: OrderFiltersInput): string {
  return [
    filters.from || filters.to ? `${filters.from ? formatDate(filters.from) : "start"} to ${filters.to ? formatDate(filters.to) : "latest"}` : null,
    filters.customer ? `customer contains "${filters.customer}"` : null,
    filters.product ? `product contains "${filters.product}"` : null,
    filters.order_number ? `order ${filters.order_number}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

function OrdersTable() {
  const { app, input, result, error } = useStockroomApp("StockroomOrdersTable");
  const [rows, setRows] = useState<OrderRow[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [total, setTotal] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  // A new tool result (the model called list_orders again) starts the table over.
  useEffect(() => {
    const page = pageOf(result);
    setRows(page?.orders ?? []);
    setNextCursor(page?.next_cursor ?? null);
    setTotal(page?.total_matching ?? null);
    setLoadError(null);
  }, [result]);

  if (error) return <p className="sr-error">Couldn't connect to the chat: {error.message}</p>;
  if (!result) return <p className="sr-muted">Loading orders…</p>;

  const page = pageOf(result);
  // An error, or no structured content: show the tool's own words instead.
  if (result.isError || !page) {
    const text = textOf(result.content) || "The orders couldn't be shown.";
    return <p className={result.isError ? "sr-error" : undefined}>{text}</p>;
  }

  const filters = filtersOf(input);
  const filterText = describeFilters(filters);

  async function showMore() {
    if (!app || !nextCursor) return;
    setLoading(true);
    setLoadError(null);
    try {
      const more = await app.callServerTool({ name: "list_orders", arguments: { ...filters, cursor: nextCursor } });
      const next = pageOf(more);
      if (more.isError || !next) {
        setLoadError(textOf(more.content) || "The next page couldn't be loaded.");
        return;
      }
      setRows((current) => [...current, ...next.orders]);
      setNextCursor(next.next_cursor);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : "The next page couldn't be loaded.");
    } finally {
      setLoading(false);
    }
  }

  if (rows.length === 0) {
    return (
      <div className="sr-card">
        <strong>No orders</strong>
        <p className="sr-muted">{filterText ? `Nothing matches ${filterText}.` : "This company has no orders yet."}</p>
      </div>
    );
  }

  const atLimit = rows.length >= MAX_ROWS;
  return (
    <div className="sr-card orders">
      <div className="orders-head">
        <strong>Orders</strong>
        <span className="sr-muted">
          Showing {formatCount(rows.length)}
          {total !== null ? ` of ${formatCount(total)}` : ""}, newest first
          {filterText ? ` · ${filterText}` : ""}
        </span>
      </div>
      <div className="orders-scroll">
        <table>
          <thead>
            <tr>
              <th>Order</th>
              <th>Date</th>
              <th>Customer</th>
              <th className="num wide">Products</th>
              <th className="num wide">Units</th>
              <th className="num">Total</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((order) => (
              <tr key={order.order_number}>
                <td>{order.order_number}</td>
                <td>{formatDate(order.order_date)}</td>
                <td>
                  {order.customer}
                  <div className="sr-muted">{order.city}</div>
                </td>
                <td className="num wide">{formatCount(order.products)}</td>
                <td className="num wide">{formatCount(order.units)}</td>
                <td className="num">{formatPkr(order.total)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {(nextCursor || loadError) && (
        <div className="orders-foot">
          <span className={loadError ? "sr-error" : "sr-muted"}>
            {loadError ?? (atLimit ? "That's a lot of orders: ask in the chat with a narrower date range or a customer." : "")}
          </span>
          {nextCursor && !atLimit && (
            <button type="button" onClick={showMore} disabled={loading || !app}>
              {loading ? "Loading…" : "Show more"}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <OrdersTable />
    </StrictMode>,
  );
}
