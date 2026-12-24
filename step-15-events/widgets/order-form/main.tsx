import type { App } from "@modelcontextprotocol/ext-apps/react";
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { CreatedOrder, OrderFormOptions, OrderFormStart } from "../../src/widgets/payloads";
import { formatDate, formatPkr, textOf } from "../shared/format";
import "../shared/theme.css";
import { useStockroomApp } from "../shared/use-stockroom-app";
import "./order-form.css";

/**
 * OrderForm: the user fills in a new order and creates it from inside the chat.
 *
 * How it talks to the server (all through the host, with app.callServerTool):
 *
 *   model calls open_order_form ──> host shows this widget with the pre-fill
 *   widget  calls get_order_form_options ──> host ──> our server ──> choices
 *   user presses Create order
 *   widget  calls create_order ──> host ──> our server ──> the saved order
 *   widget  tells the model with app.updateModelContext (no chat message)
 *
 * The widget never talks to our server directly (the iframe can't reach the
 * network). The host forwards each call over its own connection, with the
 * user's token, so create_order runs exactly as if the model had called it:
 * same validation, same company checks, same single transaction.
 */

interface Line {
  product: string;
  quantity: number;
}

type Options = OrderFormOptions;

const ORDER_NUMBER = /^[A-Za-z0-9-]{1,40}$/;

function startOf(value: unknown): OrderFormStart | null {
  const start = value as Partial<OrderFormStart> | undefined;
  if (!start || typeof start.order_date !== "string" || !Array.isArray(start.lines)) return null;
  return start as OrderFormStart;
}

/** Calls one of our tools through the host and returns its structured result, or the tool's error text. */
async function callTool<T>(app: App, name: string, args: Record<string, unknown>): Promise<{ ok: true; value: T } | { ok: false; message: string }> {
  try {
    const result = await app.callServerTool({ name, arguments: args });
    if (result.isError || !result.structuredContent) {
      return { ok: false, message: textOf(result.content) || `${name} didn't answer.` };
    }
    return { ok: true, value: result.structuredContent as T };
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : `${name} couldn't be reached.` };
  }
}

/** The checks create_order makes too, so the user sees problems before pressing the button. */
function problemsOf(orderNumber: string, customer: string, orderDate: string, lines: Line[], options: Options | null): string[] {
  const problems: string[] = [];
  if (!ORDER_NUMBER.test(orderNumber.trim())) problems.push("Order number: 1 to 40 letters, digits or '-', e.g. WEB-1001.");
  if (!customer) problems.push("Pick a customer.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(orderDate)) problems.push("Pick an order date.");
  const filled = lines.filter((l) => l.product);
  if (filled.length === 0) problems.push("Add at least one product.");
  if (new Set(filled.map((l) => l.product.toLowerCase())).size !== filled.length) problems.push("Each product may appear only once.");
  if (filled.some((l) => !Number.isInteger(l.quantity) || l.quantity < 1 || l.quantity > 100_000)) problems.push("Quantities are whole numbers from 1 to 100000.");
  if (options && filled.some((l) => !options.products.some((p) => p.name === l.product))) problems.push("Pick every product from the list.");
  return problems;
}

function OrderForm() {
  const { app, result, error } = useStockroomApp("StockroomOrderForm");
  const [options, setOptions] = useState<Options | null>(null);
  const [optionsError, setOptionsError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [orderNumber, setOrderNumber] = useState("");
  const [customer, setCustomer] = useState(""); // the customer's email: unique, and create_order accepts it
  const [orderDate, setOrderDate] = useState("");
  const [lines, setLines] = useState<Line[]>([{ product: "", quantity: 1 }]);
  const [unmatched, setUnmatched] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatedOrder | null>(null);

  const start = startOf(result?.structuredContent);

  // 1. When the host connects, load the pickers' choices through the host.
  async function loadOptions(searchText?: string) {
    if (!app) return;
    setOptionsError(null);
    const loaded = await callTool<Options>(app, "get_order_form_options", searchText ? { search: searchText } : {});
    if (loaded.ok) setOptions(loaded.value);
    else setOptionsError(loaded.message);
  }
  useEffect(() => {
    void loadOptions();
  }, [app]);

  // 2. Pre-fill from open_order_form's result, matching the model's words to real choices.
  useEffect(() => {
    if (!start || !options) return;
    const missing: string[] = [];
    setOrderNumber(start.order_number ?? "");
    setOrderDate(start.order_date);
    if (start.customer) {
      const wanted = start.customer.toLowerCase();
      const match = options.customers.find((c) => c.email === wanted || c.name.toLowerCase() === wanted);
      if (match) setCustomer(match.email);
      else missing.push(`customer "${start.customer}"`);
    }
    const prefilled = start.lines.flatMap((line) => {
      const match = options.products.find((p) => p.name.toLowerCase() === line.product.toLowerCase());
      if (!match) {
        missing.push(`product "${line.product}"`);
        return [];
      }
      return [{ product: match.name, quantity: line.quantity }];
    });
    setLines(prefilled.length > 0 ? prefilled : [{ product: "", quantity: 1 }]);
    setUnmatched(missing);
    setCreated(null);
    setSaveError(null);
    // Only when a new tool result or a first set of choices arrives.
  }, [result, options === null]);

  if (error) return <p className="sr-error">Couldn't connect to the chat: {error.message}</p>;
  if (result?.isError) return <p className="sr-error">{textOf(result.content)}</p>;
  if (!result || !app) return <p className="sr-muted">Opening the order form…</p>;
  if (optionsError && !options) return <p className="sr-error">The form's choices couldn't be loaded: {optionsError}</p>;
  if (!options) return <p className="sr-muted">Loading customers and products…</p>;

  // 3. After saving: the receipt, priced by the database.
  if (created) {
    return (
      <div className="sr-card receipt">
        <strong>Order {created.order_number} created</strong>
        <p className="sr-muted">
          {created.customer} · {formatDate(created.order_date)}
        </p>
        <table>
          <tbody>
            {created.lines.map((l) => (
              <tr key={l.product}>
                <td>
                  {l.quantity} × {l.product}
                </td>
                <td className="num">{formatPkr(l.line_total)}</td>
              </tr>
            ))}
            <tr>
              <td>
                <strong>Total</strong>
              </td>
              <td className="num">
                <strong>{formatPkr(created.total)}</strong>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    );
  }

  const priceOf = (name: string) => options.products.find((p) => p.name === name)?.list_price ?? 0;
  const total = lines.reduce((sum, l) => sum + priceOf(l.product) * (Number.isFinite(l.quantity) ? l.quantity : 0), 0);
  const problems = problemsOf(orderNumber, customer, orderDate, lines, options);
  const setLine = (i: number, change: Partial<Line>) => setLines((current) => current.map((l, j) => (j === i ? { ...l, ...change } : l)));
  const more = options.customers_total > options.customers.length || options.products_total > options.products.length;

  // 4. The user presses Create order: the widget calls create_order through the host.
  async function createOrder() {
    setSaving(true);
    setSaveError(null);
    const saved = await callTool<CreatedOrder>(app!, "create_order", {
      order_number: orderNumber.trim(),
      customer,
      order_date: orderDate,
      lines: lines.filter((l) => l.product).map((l) => ({ product: l.product, quantity: l.quantity })),
    });
    setSaving(false);
    if (!saved.ok) {
      setSaveError(saved.message);
      return;
    }
    setCreated(saved.value);
    // Let the model know, without adding a message to the chat, so a
    // follow-up question ("what did I just order?") has the answer.
    await app!
      .updateModelContext({
        content: [{ type: "text", text: `The user created order ${saved.value.order_number} for ${saved.value.customer} in the order form, total PKR ${saved.value.total}.` }],
        structuredContent: { created_order: saved.value },
      })
      .catch(() => undefined); // a host without this feature still shows the receipt
  }

  return (
    <div className="sr-card form">
      <strong>New order</strong>
      {unmatched.length > 0 && (
        <p className="sr-error">Couldn't find {unmatched.join(", ")}. Pick from the lists below.</p>
      )}
      {more && (
        <div className="form-row">
          <label>
            Search customers and products
            <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="e.g. karachi or oil" maxLength={100} />
          </label>
          <div style={{ alignSelf: "end" }}>
            <button type="button" onClick={() => void loadOptions(search.trim().length >= 2 ? search.trim() : undefined)}>
              Search
            </button>
          </div>
        </div>
      )}
      <div className="form-row">
        <label>
          Order number
          <input value={orderNumber} onChange={(e) => setOrderNumber(e.target.value)} placeholder="WEB-1001" maxLength={40} />
        </label>
        <label>
          Order date
          <input type="date" value={orderDate} onChange={(e) => setOrderDate(e.target.value)} />
        </label>
      </div>
      <label>
        Customer
        <select value={customer} onChange={(e) => setCustomer(e.target.value)}>
          <option value="">Choose a customer…</option>
          {options.customers.map((c) => (
            <option key={c.email} value={c.email}>
              {c.name} · {c.city}
            </option>
          ))}
        </select>
      </label>
      <div className="lines">
        <span className="sr-muted">Products (priced at today's list price)</span>
        {lines.map((line, i) => (
          <div className="line" key={i}>
            <select value={line.product} onChange={(e) => setLine(i, { product: e.target.value })} aria-label="Product">
              <option value="">Choose a product…</option>
              {options.products.map((p) => (
                <option key={p.name} value={p.name}>
                  {p.name} · {formatPkr(p.list_price)}
                </option>
              ))}
            </select>
            <input
              type="number"
              min={1}
              max={100000}
              value={Number.isFinite(line.quantity) ? line.quantity : ""}
              onChange={(e) => setLine(i, { quantity: e.target.valueAsNumber })}
              aria-label="Quantity"
            />
            <span className="amount">{line.product ? formatPkr(priceOf(line.product) * (line.quantity || 0)) : ""}</span>
            <button type="button" className="link" onClick={() => setLines((current) => current.filter((_, j) => j !== i))} disabled={lines.length === 1}>
              Remove
            </button>
          </div>
        ))}
        <div>
          <button type="button" className="link" onClick={() => setLines((current) => [...current, { product: "", quantity: 1 }])} disabled={lines.length >= 50}>
            + Add product
          </button>
        </div>
      </div>
      {problems.length > 0 && (
        <ul className="problems sr-muted">
          {problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}
      {saveError && <p className="sr-error">Nothing was saved: {saveError}</p>}
      <div className="form-foot">
        <span className="total">Total {formatPkr(total)}</span>
        <button type="button" className="primary" onClick={() => void createOrder()} disabled={saving || problems.length > 0}>
          {saving ? "Creating…" : "Create order"}
        </button>
      </div>
    </div>
  );
}

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <OrderForm />
    </StrictMode>,
  );
}
