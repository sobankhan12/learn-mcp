import { describe, expect, it } from "vitest";
import { parseCsv } from "../src/imports/csv";
import { batchMessages, IMPORT_LIMITS, importBatchSchema, lineList, planImport, sendGroups } from "../src/imports/plan";

/**
 * The pure part of bulk_import_orders (step 12): reading the CSV, grouping its
 * lines into orders, and cutting them into queue messages. No database here.
 */

const HEADER = "order_number,order_date,customer,product,quantity";
const csv = (...lines: string[]) => [HEADER, ...lines].join("\n");
const ENVELOPE = { orgId: "org-a", userId: "user-a", requestId: crypto.randomUUID() };

describe("parseCsv", () => {
  it("reads quoted fields with commas, doubled quotes and line breaks", () => {
    const result = parseCsv('a,"b, c","say ""hi""","two\nlines"\n');
    expect(result).toEqual({ ok: true, rows: [{ line: 1, fields: ["a", "b, c", 'say "hi"', "two\nlines"] }] });
  });

  it("handles CRLF, a byte order mark and blank lines, keeping real line numbers", () => {
    const result = parseCsv("\uFEFFh1,h2\r\n\r\nx,y\r\n");
    expect(result).toEqual({ ok: true, rows: [{ line: 1, fields: ["h1", "h2"] }, { line: 3, fields: ["x", "y"] }] });
  });

  it("refuses a quote that is never closed", () => {
    const result = parseCsv('a,"open\nb,c');
    expect(result.ok).toBe(false);
  });
});

describe("planImport", () => {
  it("groups lines into orders in the order they appear, and numbers them", () => {
    const result = planImport(csv("1301,2026-12-01,Lahore Mart,Sugar 1kg,10", "1302,,Karachi Foods,Cooking Oil 5L,4", "1301,2026-12-01,Lahore Mart,Black Tea 900g,2"));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan).toMatchObject({ totalItems: 2, totalLines: 3, failed: [] });
    expect(result.plan.items).toEqual([
      {
        item: 1,
        csv_lines: "2, 4",
        order_number: "1301",
        order_date: "2026-12-01",
        customer: "Lahore Mart",
        lines: [
          { product: "Sugar 1kg", quantity: 10 },
          { product: "Black Tea 900g", quantity: 2 },
        ],
      },
      // An empty date is left out: the consumer uses today, as create_order does.
      { item: 2, csv_lines: "3", order_number: "1302", customer: "Karachi Foods", lines: [{ product: "Cooking Oil 5L", quantity: 4 }] },
    ]);
  });

  it("accepts the header in any case, with spaces around the names", () => {
    expect(planImport(" Order_Number , ORDER_DATE,customer,product,quantity\n1,,A,B,1").ok).toBe(true);
  });

  it.each([
    ["a wrong header", "number,date,customer,product,quantity\n1,,A,B,1", /first line must be the header/],
    ["no order lines", HEADER, /no order lines/],
    ["a line with too few fields", csv("1,,A,B"), /exactly 5 fields.*line 2 has 4/],
    ["a line with no order number", csv(",,A,B,1"), /Line 2 has no order_number/],
    ["text over the limit", `${HEADER}\n${"x".repeat(IMPORT_LIMITS.maxChars)}`, /the limit is 100000/],
  ])("refuses the whole import for %s", (_name, text, message) => {
    const result = planImport(text);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.problem).toMatch(message);
  });

  it("refuses more orders than the limit", () => {
    const lines = Array.from({ length: IMPORT_LIMITS.maxItems + 1 }, (_, i) => `N-${i},,A,B,1`);
    const result = planImport(csv(...lines));
    expect(result.ok).toBe(false);
  });

  it("fails one bad order and keeps the rest, with a reason for each", () => {
    const result = planImport(
      csv(
        "OK-1,,Lahore Mart,Sugar 1kg,1",
        "MIX-1,,Lahore Mart,Sugar 1kg,1",
        "MIX-1,,Karachi Foods,Black Tea 900g,1",
        "QTY-1,,Lahore Mart,Sugar 1kg,two",
        "ZERO-1,,Lahore Mart,Sugar 1kg,0",
        "DUP-1,,Lahore Mart,Sugar 1kg,1",
        "DUP-1,,Lahore Mart,sugar 1KG,2",
        "bad number!,,Lahore Mart,Sugar 1kg,1",
        "DATE-1,2026-02-30,Lahore Mart,Sugar 1kg,1",
        "FUTURE-1,2999-01-01,Lahore Mart,Sugar 1kg,1",
      ),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan.items.map((i) => i.order_number)).toEqual(["OK-1"]);
    const reasons = Object.fromEntries(result.plan.failed.map((f) => [f.order_number, f.reason]));
    expect(reasons["MIX-1"]).toMatch(/different customers or dates/);
    expect(reasons["QTY-1"]).toMatch(/line 5: quantity "two"/);
    expect(reasons["ZERO-1"]).toMatch(/at least 1/);
    expect(reasons["DUP-1"]).toMatch(/same product appears on two lines/);
    expect(reasons["bad number!"]).toMatch(/order_number must be/);
    expect(reasons["DATE-1"]).toMatch(/real calendar date/);
    expect(reasons["FUTURE-1"]).toMatch(/in the future/);
    // Failed orders keep their place in the numbering.
    expect(result.plan.failed.find((f) => f.order_number === "MIX-1")).toMatchObject({ item: 2, csv_lines: "3-4" });
  });
});

describe("lineList", () => {
  it("joins runs into ranges and fits 40 characters", () => {
    expect(lineList([3, 4, 5, 9])).toBe("3-5, 9");
    const long = lineList(Array.from({ length: 30 }, (_, i) => 100 + i * 2));
    expect(long.length).toBeLessThanOrEqual(40);
    expect(long.endsWith(", ...")).toBe(true);
  });
});

describe("batchMessages and sendGroups", () => {
  const items = (n: number, product = "Sugar 1kg") =>
    Array.from({ length: n }, (_, i) => ({ item: i + 1, csv_lines: `${i + 2}`, order_number: `N-${i + 1}`, customer: "Lahore Mart", lines: [{ product, quantity: 1 }] }));

  it("puts up to 50 orders in a message, each in the tenant envelope, and every message passes the consumer's schema", () => {
    const importId = crypto.randomUUID();
    const messages = batchMessages(ENVELOPE, importId, items(120));
    expect(messages.map((m) => m.items.length)).toEqual([50, 50, 20]);
    expect(messages.map((m) => m.batch)).toEqual([1, 2, 3]);
    for (const m of messages) {
      expect(m.tenant).toEqual(ENVELOPE);
      expect(importBatchSchema.safeParse(m).success).toBe(true);
    }
  });

  it("starts a new message before one grows past the byte limit", () => {
    // 50 lines of 200-character product names per order: about 11 KB each.
    const big = Array.from({ length: 20 }, (_, i) => ({
      item: i + 1,
      csv_lines: `${i + 2}`,
      order_number: `B-${i + 1}`,
      customer: "Lahore Mart",
      lines: Array.from({ length: 50 }, (_, j) => ({ product: `${"p".repeat(196)}${String(j).padStart(4, "0")}`, quantity: 1 })),
    }));
    const messages = batchMessages(ENVELOPE, crypto.randomUUID(), big);
    expect(messages.length).toBeGreaterThan(1);
    for (const m of messages) expect(new TextEncoder().encode(JSON.stringify(m)).length).toBeLessThan(128_000);
    const groups = sendGroups(messages);
    for (const g of groups) expect(new TextEncoder().encode(JSON.stringify(g)).length).toBeLessThan(256_000);
    expect(groups.flat()).toEqual(messages);
  });
});
