import type { ServerContext } from "@modelcontextprotocol/server";
import { beforeAll, describe, expect, it } from "vitest";
import copyDemoCompany from "../db/seed/copy-demo-company.sql?raw";
import { forTenant } from "../src/db/tenant";
import { rpc } from "./helpers/mcp";
import { type Connection, signUpAndConnect } from "./helpers/oauth";
import { withOwnerDb } from "./helpers/owner-db";

interface ToolResult {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
}

interface CreatedOrder {
  order_number: string;
  order_date: string;
  customer: string;
  lines: { product: string; quantity: number; unit_price: number; line_total: number }[];
  total: number;
}

async function callTool(c: Connection, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const reply = await rpc(c.accessToken, "tools/call", { name, arguments: args }, name);
  expect(reply.error).toBeUndefined();
  return reply.result as unknown as ToolResult;
}

const textOf = (r: ToolResult) => r.content[0]?.text ?? "";

/** How many orders with this number alice's company has, read as the owner. */
const countOrders = (orgId: string, orderNumber: string) =>
  withOwnerDb(
    async (db) => (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND order_number = $2", [orgId, orderNumber])).rows[0]?.n,
    { tenant: orgId },
  );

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

describe("create_order", () => {
  it("is listed as a write that isn't destructive", async () => {
    const reply = await rpc(alice.accessToken, "tools/list", {});
    const tool = (reply.result?.tools as { name: string; annotations?: Record<string, boolean> }[]).find((t) => t.name === "create_order");
    expect(tool?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
  });

  it("creates the order and its lines, priced at today's list price", async () => {
    const result = await callTool(alice, "create_order", {
      order_number: "WEB-1001",
      customer: "lahore mart",
      order_date: "2026-12-01",
      lines: [
        { product: "Cooking Oil 5L", quantity: 3 },
        { product: "sugar 1kg", quantity: 10 },
      ],
    });
    expect(result.isError).not.toBe(true);
    const order = result.structuredContent as unknown as CreatedOrder;
    expect(order).toMatchObject({ order_number: "WEB-1001", order_date: "2026-12-01", customer: "Lahore Mart" });
    // Cooking Oil lists at 3450 now (it sold at 3200 before June): the line copies today's price.
    const oil = order.lines.find((l) => l.product === "Cooking Oil 5L");
    expect(oil).toEqual({ product: "Cooking Oil 5L", quantity: 3, unit_price: 3450, line_total: 10350 });
    expect(order.total).toBeCloseTo(order.lines.reduce((s, l) => s + l.line_total, 0), 2);

    // It shows up as alice's newest order.
    const listed = await callTool(alice, "list_orders", { customer: "lahore", from: "2026-12-01", to: "2026-12-01" });
    expect((listed.structuredContent as { orders: { order_number: string; total: number }[] }).orders).toContainEqual(
      expect.objectContaining({ order_number: "WEB-1001", total: order.total }),
    );
  });

  it("refuses an order number that's already used, and doesn't create a second order", async () => {
    const again = await callTool(alice, "create_order", {
      order_number: "WEB-1001",
      customer: "Lahore Mart",
      lines: [{ product: "Sugar 1kg", quantity: 1 }],
    });
    expect(again.isError).toBe(true);
    expect(textOf(again)).toContain("already exists");
    expect(await countOrders(alice.orgId, "WEB-1001")).toBe(1);
  });

  it("says 'not found' for an unknown product, and saves nothing", async () => {
    const result = await callTool(alice, "create_order", {
      order_number: "WEB-2001",
      customer: "Lahore Mart",
      lines: [
        { product: "Sugar 1kg", quantity: 1 },
        { product: "Unicorn Milk", quantity: 1 },
      ],
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('No product "Unicorn Milk" in your company');
    expect(await countOrders(alice.orgId, "WEB-2001")).toBe(0);
  });

  it("gives the same 'not found' for another company's customer as for one that doesn't exist", async () => {
    // carol's company has no customers at all; alice's has Lahore Mart.
    const theirs = await callTool(carol, "create_order", { order_number: "C-1", customer: "Lahore Mart", lines: [{ product: "Sugar 1kg", quantity: 1 }] });
    const nobody = await callTool(carol, "create_order", { order_number: "C-1", customer: "Nobody Shop", lines: [{ product: "Sugar 1kg", quantity: 1 }] });
    expect(theirs.isError).toBe(true);
    expect(textOf(theirs).replace("Lahore Mart", "X")).toBe(textOf(nobody).replace("Nobody Shop", "X"));
  });

  it("lets another company use the same order number (numbers are per company)", async () => {
    // Seed nothing for carol: she can't order without customers, but the
    // number check must not say "already exists" because alice used it.
    const result = await callTool(carol, "create_order", { order_number: "WEB-1001", customer: "Lahore Mart", lines: [{ product: "Sugar 1kg", quantity: 1 }] });
    expect(textOf(result)).not.toContain("already exists");
  });

  it("refuses bad input with messages the model can act on", async () => {
    const base = { order_number: "WEB-3001", customer: "Lahore Mart", lines: [{ product: "Sugar 1kg", quantity: 1 }] };
    const attempts: Record<string, Record<string, unknown>> = {
      "zero quantity": { ...base, lines: [{ product: "Sugar 1kg", quantity: 0 }] },
      "half a unit": { ...base, lines: [{ product: "Sugar 1kg", quantity: 1.5 }] },
      "no lines": { ...base, lines: [] },
      "same product twice": { ...base, lines: [{ product: "Sugar 1kg", quantity: 1 }, { product: "SUGAR 1KG", quantity: 2 }] },
      "a price sent in": { ...base, lines: [{ product: "Sugar 1kg", quantity: 1, unit_price: 1 }] },
      "a bad order number": { ...base, order_number: "WEB 1001; DROP" },
      "a date that doesn't exist": { ...base, order_date: "2026-02-30" },
      "a future date": { ...base, order_date: "2099-01-01" },
      "a company id": { ...base, org_id: "someone-else" },
    };
    for (const [what, args] of Object.entries(attempts)) {
      const result = await callTool(alice, "create_order", args);
      expect(result.isError, what).toBe(true);
    }
    expect(await countOrders(alice.orgId, "WEB-3001")).toBe(0);
  });
});

describe("forTenant", () => {
  it("rolls back everything when a step fails part-way, so no order is left without lines", async () => {
    const ctx = { http: { authInfo: { token: "", clientId: "", scopes: [], extra: { tenant: { userId: alice.userId, orgId: alice.orgId, role: "admin", tier: "shared", database: "HYPERDRIVE", requestId: crypto.randomUUID() } } } } } as unknown as Pick<
      ServerContext,
      "http"
    >;
    await expect(
      forTenant(ctx, async (db, { orgId }) => {
        const customer = (await db.query<{ id: string }>("SELECT customer_id::text AS id FROM customers WHERE org_id = $1 LIMIT 1", [orgId])).rows[0];
        await db.query("INSERT INTO orders (org_id, order_number, customer_id, order_date) VALUES ($1, 'HALF-1', $2, '2026-12-01')", [orgId, customer?.id]);
        throw new Error("the lines failed");
      }),
    ).rejects.toThrow("the lines failed");
    expect(await countOrders(alice.orgId, "HALF-1")).toBe(0);
  });
});
