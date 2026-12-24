import { beforeAll, describe, expect, it } from "vitest";
import copyDemoCompany from "../db/seed/copy-demo-company.sql?raw";
import { rpc } from "./helpers/mcp";
import { type Connection, signUpAndConnect } from "./helpers/oauth";
import { withOwnerDb } from "./helpers/owner-db";

interface ToolResult {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
}

interface Order {
  order_number: string;
  order_date: string;
  customer: string;
  city: string;
  products: number;
  units: number;
  total: number;
}

interface OrdersPage {
  orders: Order[];
  next_cursor: string | null;
  total_matching: number | null;
}

interface Summary {
  totals: { orders: number; units: number; revenue: number };
  groups_shown: number;
  groups_total: number;
  rows: Record<string, string | number | null>[];
}

async function callTool(c: Connection, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const reply = await rpc(c.accessToken, "tools/call", { name, arguments: args }, name);
  expect(reply.error).toBeUndefined();
  return reply.result as unknown as ToolResult;
}

const page = (r: ToolResult) => r.structuredContent as unknown as OrdersPage;
const summary = (r: ToolResult) => r.structuredContent as unknown as Summary;

// The demo company has 234 orders from 2025-12-02 to 2026-11-28, 12
// customers and 16 products. alice's company gets a copy; carol's has none.
let alice: Connection;
let carol: Connection;

beforeAll(async () => {
  alice = await signUpAndConnect();
  carol = await signUpAndConnect();
  await withOwnerDb(async (db) => {
    await db.query("BEGIN");
    await db.query("SELECT set_config('seed.target_org', $1, true)", [alice.orgId]);
    await db.query(copyDemoCompany);
    await db.query("COMMIT");
  });
});

describe("list_orders", () => {
  it("shows the newest 20 first, with the total and a cursor for more", async () => {
    const first = page(await callTool(alice, "list_orders"));
    expect(first.orders).toHaveLength(20);
    expect(first.total_matching).toBe(234);
    expect(first.next_cursor).toEqual(expect.any(String));
    expect(first.orders[0]?.order_date).toBe("2026-11-28");
    const dates = first.orders.map((o) => o.order_date);
    expect(dates).toEqual([...dates].sort().reverse());
    // The internal key stays inside the cursor.
    expect(Object.keys(first.orders[0] ?? {})).not.toContain("order_id");
  });

  it("pages through every order exactly once, even where orders share a date", async () => {
    const seen: Order[] = [];
    let cursor: string | null | undefined;
    let pages = 0;
    do {
      const result = await callTool(alice, "list_orders", { limit: 50, ...(cursor ? { cursor } : {}) });
      expect(result.isError).not.toBe(true);
      const p = page(result);
      seen.push(...p.orders);
      // Only the first page pays for the count.
      expect(p.total_matching === null).toBe(pages > 0);
      cursor = p.next_cursor;
      pages++;
    } while (cursor && pages < 10);

    expect(pages).toBe(5);
    expect(seen).toHaveLength(234);
    expect(new Set(seen.map((o) => o.order_number)).size).toBe(234);
  });

  it("filters by date range, customer and product", async () => {
    const june = page(await callTool(alice, "list_orders", { from: "2026-06-01", to: "2026-06-30", limit: 50 }));
    expect(june.orders.length).toBeGreaterThan(0);
    expect(june.orders.every((o) => o.order_date >= "2026-06-01" && o.order_date <= "2026-06-30")).toBe(true);

    const karachi = page(await callTool(alice, "list_orders", { customer: "KARACHI", limit: 50 }));
    expect(karachi.orders.length).toBeGreaterThan(0);
    expect(new Set(karachi.orders.map((o) => o.customer))).toEqual(new Set(["Karachi Foods"]));

    const oil = page(await callTool(alice, "list_orders", { product: "cooking oil" }));
    expect(oil.total_matching).toBeGreaterThan(0);
    expect(oil.total_matching).toBeLessThan(234);
  });

  it("finds one order by its exact number, ignoring case, in the caller's company only", async () => {
    const some = page(await callTool(alice, "list_orders", { limit: 1 })).orders[0]!;
    const found = page(await callTool(alice, "list_orders", { order_number: some.order_number.toLowerCase() }));
    expect(found).toEqual({ orders: [some], next_cursor: null, total_matching: 1 });
    // Exact: part of a number, or a wildcard, finds nothing.
    for (const order_number of [some.order_number.slice(0, -1), "%"]) {
      expect(page(await callTool(alice, "list_orders", { order_number })).orders.some((o) => o.order_number === some.order_number)).toBe(false);
    }
    expect(page(await callTool(carol, "list_orders", { order_number: some.order_number })).orders).toEqual([]);
  });

  it("treats % and _ in a name as plain text, not wildcards", async () => {
    const result = page(await callTool(alice, "list_orders", { customer: "%%" }));
    expect(result.orders).toEqual([]);
    expect(result.total_matching).toBe(0);
  });

  it("refuses a cursor that was changed, or made for other filters", async () => {
    const first = page(await callTool(alice, "list_orders", { customer: "lahore", limit: 2 }));
    expect(first.next_cursor).not.toBeNull();

    const otherFilters = await callTool(alice, "list_orders", { customer: "karachi", limit: 2, cursor: first.next_cursor });
    expect(otherFilters.isError).toBe(true);
    expect(otherFilters.content[0]?.text).toContain("different filters");

    const garbage = await callTool(alice, "list_orders", { cursor: "not-a-cursor" });
    expect(garbage.isError).toBe(true);
    expect(garbage.content[0]?.text).toContain("without a cursor");
  });

  it("never shows one company's orders to another, even with its cursor", async () => {
    const empty = page(await callTool(carol, "list_orders"));
    expect(empty).toEqual({ orders: [], next_cursor: null, total_matching: 0 });

    // A cursor only says where to continue; carol's company still has nothing.
    const aliceCursor = page(await callTool(alice, "list_orders")).next_cursor;
    const borrowed = page(await callTool(carol, "list_orders", { cursor: aliceCursor }));
    expect(borrowed.orders).toEqual([]);
  });

  it("refuses a backwards range, a page over 50 and unknown arguments", async () => {
    expect((await callTool(alice, "list_orders", { from: "2026-06-01", to: "2026-01-01" })).isError).toBe(true);
    expect((await callTool(alice, "list_orders", { limit: 500 })).isError).toBe(true);
    expect((await callTool(alice, "list_orders", { org_id: "someone-else" })).isError).toBe(true);
  });
});

describe("get_sales_summary", () => {
  it("by month: twelve months that add up to the grand total", async () => {
    const s = summary(await callTool(alice, "get_sales_summary", { group_by: "month" }));
    expect(s.groups_total).toBe(12);
    expect(s.rows.map((r) => r.month)).toEqual([...s.rows.map((r) => r.month)].sort());
    expect(s.totals.orders).toBe(234);
    expect(s.totals.revenue).toBeCloseTo(6_571_955, 2);
    const sum = s.rows.reduce((total, r) => total + Number(r.revenue), 0);
    expect(sum).toBeCloseTo(s.totals.revenue, 2);
    const share = s.rows.reduce((total, r) => total + Number(r.percent_of_revenue), 0);
    expect(share).toBeCloseTo(100, 0);
  });

  it("by month with a limit: the latest months, oldest first", async () => {
    const s = summary(await callTool(alice, "get_sales_summary", { group_by: "month", limit: 3 }));
    expect(s.rows.map((r) => r.month)).toEqual(["2026-09", "2026-10", "2026-11"]);
    expect(s.groups_total).toBe(12);
    // The totals still cover the whole range, not just the rows shown.
    expect(s.totals.orders).toBe(234);
  });

  it("by product and by customer: biggest first, and says how many were left out", async () => {
    const products = await callTool(alice, "get_sales_summary", { group_by: "product", limit: 3 });
    const p = summary(products);
    expect(p.rows).toHaveLength(3);
    expect(p.groups_total).toBe(16);
    expect(Number(p.rows[0]?.revenue)).toBeGreaterThanOrEqual(Number(p.rows[1]?.revenue));
    expect(products.content[0]?.text).toContain("Showing 3 of 16 products");

    const customers = summary(await callTool(alice, "get_sales_summary", { group_by: "customer", from: "2026-01-01", to: "2026-03-31" }));
    expect(customers.groups_total).toBeLessThanOrEqual(12);
    expect(customers.rows[0]).toEqual(
      expect.objectContaining({ customer: expect.any(String), city: expect.any(String), orders: expect.any(Number) }),
    );
  });

  it("shows nothing for a company with no sales", async () => {
    const s = summary(await callTool(carol, "get_sales_summary", { group_by: "customer" }));
    expect(s.rows).toEqual([]);
    expect(s.totals).toEqual({ orders: 0, units: 0, revenue: 0 });
  });

  it("refuses an unknown grouping, a limit over 24 and a backwards range", async () => {
    expect((await callTool(alice, "get_sales_summary", { group_by: "city" })).isError).toBe(true);
    expect((await callTool(alice, "get_sales_summary", { group_by: "month", limit: 100 })).isError).toBe(true);
    expect((await callTool(alice, "get_sales_summary", { group_by: "month", from: "2026-06-01", to: "2026-01-01" })).isError).toBe(true);
  });
});
