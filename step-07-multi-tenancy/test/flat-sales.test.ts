import { describe, expect, it } from "vitest";
import type { Client } from "pg";
import { withOwnerDb } from "./helpers/owner-db";

// Row-level security is forced, so even the owner reads a company's rows
// only with that company set.
const asDemo = <T>(work: (db: Client) => Promise<T>) => withOwnerDb(work, { tenant: "demo-company" });

// Migration 0001 loads the old spreadsheet as-is. These checks pin down the
// problems later migrations must fix, so a change to the seed data that hides
// them fails here. Other test files copy the demo data into their own
// companies on the same branch, so every query here reads demo-company only.
describe("staging.flat_sales", () => {
  it("holds a year of order lines", async () => {
    const row = await asDemo(
      async (db) =>
        (
          await db.query<{ rows: number; orders: number; first: string; last: string }>(
            `SELECT count(*)::int AS rows, count(DISTINCT order_number)::int AS orders,
                    min(order_date)::text AS first, max(order_date)::text AS last
             FROM staging.flat_sales WHERE org_id = 'demo-company'`,
          )
        ).rows[0],
    );
    expect(row).toEqual({ rows: 533, orders: 234, first: "2025-12-02", last: "2026-11-28" });
  });

  it("breaks 1NF: some cells hold several products", async () => {
    const count = await asDemo(
      async (db) => (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM staging.flat_sales WHERE org_id = 'demo-company' AND product_name LIKE '%;%'")).rows[0]?.n,
    );
    expect(count).toBe(4);
  });

  it("shows the update anomaly: one customer with two cities", async () => {
    const cities = await asDemo(async (db) =>
      (
        await db.query<{ customer_city: string }>(
          "SELECT DISTINCT customer_city FROM staging.flat_sales WHERE org_id = 'demo-company' AND customer_name = 'Karachi Foods' ORDER BY 1",
        )
      ).rows.map((r) => r.customer_city),
    );
    expect(cities).toEqual(["Hyderabad", "Karachi"]);
  });

  it("shows the insert anomaly: a product with no order can't be stored", async () => {
    await expect(
      asDemo((db) =>
        // org_id is given so the row passes the row-level security check
        // (which runs before NOT NULL) and reaches the order_number check.
        db.query("INSERT INTO staging.flat_sales (org_id, product_name, category, unit_price, quantity) VALUES ('demo-company', 'Green Tea 100 Bags', 'Beverages', '650.00', '0')"),
      ),
    ).rejects.toThrow(/order_number/);
  });
});
