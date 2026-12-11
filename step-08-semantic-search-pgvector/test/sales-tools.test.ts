import { beforeAll, describe, expect, it } from "vitest";
import copyDemoCompany from "../db/seed/copy-demo-company.sql?raw";
import { withOwnerDb } from "./helpers/owner-db";
import { QUESTION_NAMES } from "../src/sales/questions";
import { rpc } from "./helpers/mcp";
import { type Connection, signUpAndConnect } from "./helpers/oauth";

interface ToolResult {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
}

async function callTool(c: Connection, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const reply = await rpc(c.accessToken, "tools/call", { name, arguments: args }, name);
  expect(reply.error).toBeUndefined();
  return reply.result as unknown as ToolResult;
}

type Rows = Record<string, string | number | null>[];
const rowsOf = (r: ToolResult) => (r.structuredContent as { rows: Rows }).rows;

// alice's company gets a copy of the demo sales (as the seed script does);
// carol's company has no sales at all.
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

describe("the sales tools", () => {
  it("are listed as read-only, and none takes SQL", async () => {
    const reply = await rpc(alice.accessToken, "tools/list", {});
    const tools = reply.result?.tools as { name: string; annotations?: { readOnlyHint?: boolean }; inputSchema: { properties?: object } }[];
    for (const name of ["describe_schema", "answer_business_question", "compare_designs", "list_orders", "get_sales_summary"]) {
      const tool = tools.find((t) => t.name === name);
      expect(tool?.annotations?.readOnlyHint, name).toBe(true);
      expect(Object.keys(tool?.inputSchema.properties ?? {}).some((k) => /sql|query/i.test(k)), name).toBe(false);
    }
  });

  it("refuse extra arguments, so a 'sql' field can't slip through", async () => {
    const result = await callTool(alice, "answer_business_question", { question: "monthly_revenue", sql: "DELETE FROM orders" });
    expect(result.isError).toBe(true);
  });
});

describe("answer_business_question", () => {
  it("answers all ten questions", async () => {
    for (const question of QUESTION_NAMES) {
      const result = await callTool(alice, "answer_business_question", { question });
      expect(result.isError, question).not.toBe(true);
      expect(rowsOf(result).length, question).toBeGreaterThan(0);
    }
  });

  it("monthly_revenue adds up to the year's revenue", async () => {
    const rows = rowsOf(await callTool(alice, "answer_business_question", { question: "monthly_revenue" }));
    expect(rows).toHaveLength(12);
    const total = rows.reduce((sum, r) => sum + Number(r.revenue), 0);
    expect(total).toBeCloseTo(6_571_955, 2);
  });

  it("respects the date range and the limit", async () => {
    const rows = rowsOf(
      await callTool(alice, "answer_business_question", { question: "top_products", from: "2026-01-01", to: "2026-03-31", limit: 3 }),
    );
    expect(rows).toHaveLength(3);
    expect(Number(rows[0]?.revenue)).toBeGreaterThanOrEqual(Number(rows[1]?.revenue));

    const months = rowsOf(await callTool(alice, "answer_business_question", { question: "monthly_revenue", from: "2026-01-01", to: "2026-03-31" }));
    expect(months.map((m) => m.month)).toEqual(["2026-01", "2026-02", "2026-03"]);
  });

  it("finds the price rises: Cooking Oil and Sugar", async () => {
    const rows = rowsOf(await callTool(alice, "answer_business_question", { question: "price_changes" }));
    expect(rows.map((r) => r.product)).toEqual(["Cooking Oil 5L", "Sugar 1kg"]);
  });

  it("refuses a range that ends before it starts, and a date that doesn't exist", async () => {
    const backwards = await callTool(alice, "answer_business_question", { question: "monthly_revenue", from: "2026-06-01", to: "2026-01-01" });
    expect(backwards.isError).toBe(true);
    expect(backwards.content[0]?.text).toContain("is after");
    const notADay = await callTool(alice, "answer_business_question", { question: "monthly_revenue", from: "2026-02-30" });
    expect(notADay.isError).toBe(true);
  });

  it("never shows one company's sales to another", async () => {
    for (const question of QUESTION_NAMES) {
      const rows = rowsOf(await callTool(carol, "answer_business_question", { question }));
      expect(rows, question).toEqual([]);
    }
  });
});

describe("compare_designs", () => {
  it("shows the customer that has two cities in the flat table", async () => {
    const result = await callTool(alice, "compare_designs", { comparison: "customer_details" });
    const differences = (result.structuredContent as { differences: { key: string; flat: string }[] }).differences;
    const karachi = differences.find((d) => d.key === "Karachi Foods");
    expect(karachi?.flat).toContain("Hyderabad / Karachi");
    expect(differences.map((d) => d.key)).toContain("Lahore Mart");
  });

  it("shows the flat table's totals going wrong, while revenue still matches", async () => {
    const result = await callTool(alice, "compare_designs", { comparison: "totals" });
    const { differences } = result.structuredContent as { differences: { key: string; flat: string; normalized: string }[] };
    expect(differences).toContainEqual({ key: "order lines", flat: "533", normalized: "536" });
    expect(differences.map((d) => d.key)).not.toContain("revenue");
  });

  it("says there is nothing to compare for a company with no spreadsheet", async () => {
    const result = await callTool(carol, "compare_designs", { comparison: "totals" });
    expect(result.isError).not.toBe(true);
    expect((result.structuredContent as { differences: unknown[] }).differences).toEqual([]);
    expect(result.content[0]?.text).toContain("no flat spreadsheet");
  });
});

describe("describe_schema", () => {
  it("describes the keys, with the company in every foreign key", async () => {
    const result = await callTool(alice, "describe_schema", { table: "orders" });
    const [orders] = (result.structuredContent as { tables: { name: string; constraints: { kind: string; definition: string }[] }[] }).tables;
    expect(orders?.name).toBe("public.orders");
    expect(orders?.constraints).toContainEqual({
      kind: "foreign key",
      name: expect.any(String),
      definition: "FOREIGN KEY (org_id, customer_id) REFERENCES customers(org_id, customer_id)",
    });
    expect(orders?.constraints.find((c) => c.kind === "primary key")?.definition).toBe("PRIMARY KEY (org_id, order_id)");
  });

  it("describes every table when none is named", async () => {
    const result = await callTool(alice, "describe_schema");
    const names = (result.structuredContent as { tables: { name: string }[] }).tables.map((t) => t.name);
    expect(names).toEqual(["public.customers", "public.categories", "public.products", "public.orders", "public.order_items", "staging.flat_sales"]);
  });
});
