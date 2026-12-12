import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import copyDemoCompany from "../db/seed/copy-demo-company.sql?raw";
import { setTenant, withOwnerDb } from "./helpers/owner-db";

const one = async <T>(db: Client, sql: string, params: unknown[] = []): Promise<T> => (await db.query(sql, params)).rows[0] as T;

// Row-level security is forced, so even the owner reads a company's rows
// only with that company set.
const asDemo = <T>(work: (db: Client) => Promise<T>) => withOwnerDb(work, { tenant: "demo-company" });

// Runs a statement inside a transaction that is always rolled back, so a
// test that expects a failure (or makes a change) leaves the branch as it was.
// It starts as the demo company.
const inRollback = <T>(work: (db: Client) => Promise<T>) =>
  withOwnerDb(async (db) => {
    await db.query("BEGIN");
    try {
      await setTenant(db, "demo-company");
      return await work(db);
    } finally {
      await db.query("ROLLBACK");
    }
  });

describe("the normalized sales tables (migrations 0002 to 0004)", () => {
  it("hold every order line of the spreadsheet once", async () => {
    const counts = await asDemo((db) =>
      one(
        db,
        `SELECT (SELECT count(*)::int FROM customers WHERE org_id = 'demo-company') AS customers, (SELECT count(*)::int FROM categories WHERE org_id = 'demo-company') AS categories,
                (SELECT count(*)::int FROM products WHERE org_id = 'demo-company') AS products, (SELECT count(*)::int FROM orders WHERE org_id = 'demo-company') AS orders,
                (SELECT count(*)::int FROM order_items WHERE org_id = 'demo-company') AS items`,
      ),
    );
    // 533 rows, 4 of them with two products each (+4), one product listed twice on order 1133 (-1).
    expect(counts).toEqual({ customers: 12, categories: 5, products: 16, orders: 234, items: 536 });
  });

  it("give the same revenue as the flat table, to the rupee", async () => {
    const totals = await asDemo((db) =>
      one<{ flat: string; normalized: string }>(
        db,
        `SELECT (SELECT sum(q::int * p::numeric) FROM staging.flat_sales,
                   unnest(string_to_array(unit_price, '; '), string_to_array(quantity, '; ')) AS x(p, q)
                 WHERE org_id = 'demo-company')::text AS flat,
                (SELECT sum(quantity * unit_price) FROM order_items WHERE org_id = 'demo-company')::text AS normalized`,
      ),
    );
    expect(totals.normalized).toBe(totals.flat);
  });

  it("store each customer's city once (Karachi Foods: its latest, Hyderabad)", async () => {
    const row = await asDemo((db) => one(db, "SELECT city, email FROM customers WHERE org_id = 'demo-company' AND name = 'Karachi Foods'"));
    expect(row).toEqual({ city: "Hyderabad", email: "orders@karachifoods.example" });
  });

  it("keep each sale's own price: Cooking Oil sold at 3200 before 1 June, lists at 3450 now", async () => {
    const row = await asDemo((db) =>
      one(
        db,
        `SELECT p.list_price::text AS list, array_agg(DISTINCT i.unit_price::text ORDER BY i.unit_price::text) AS sold
         FROM products p JOIN order_items i USING (org_id, product_id)
         WHERE p.org_id = 'demo-company' AND p.name = 'Cooking Oil 5L' GROUP BY p.list_price`,
      ),
    );
    expect(row).toEqual({ list: "3450.00", sold: ["3200.00", "3450.00"] });
  });

  it("refuse an order that points at another company's customer", async () => {
    await expect(
      inRollback(async (db) => {
        const c = await one<{ customer_id: string }>(db, "SELECT customer_id FROM customers WHERE org_id = 'demo-company' LIMIT 1");
        // Act as other-co, so the row passes row-level security and the
        // foreign key is what refuses it.
        await setTenant(db, "other-co");
        await db.query("INSERT INTO orders (org_id, order_number, customer_id, order_date) VALUES ('other-co', 'X-1', $1, '2026-12-01')", [
          c.customer_id,
        ]);
      }),
    ).rejects.toThrow(/foreign key constraint/);
  });

  it("refuse bad values: zero quantity, negative price, malformed email, unknown company id", async () => {
    const attempts = [
      "UPDATE order_items SET quantity = 0 WHERE org_id = 'demo-company'",
      "UPDATE products SET list_price = -1 WHERE org_id = 'demo-company'",
      "UPDATE customers SET email = 'Not An Email' WHERE org_id = 'demo-company'",
      "INSERT INTO categories (org_id, name) VALUES ('org:with:colons', 'Snacks')",
      "INSERT INTO categories (org_id, name) VALUES ('demo-company', 'Grocery')",
    ];
    for (const sql of attempts) {
      await expect(inRollback((db) => db.query(sql)), sql).rejects.toThrow(/violates/);
    }
  });

  it("the seed copies the demo company into another company, and a second run adds nothing", async () => {
    const counts = await inRollback(async (db) => {
      await db.query("SELECT set_config('seed.target_org', 'my-company', true)");
      await db.query(copyDemoCompany);
      await db.query(copyDemoCompany);
      // The seed ends as the target company; one company at a time can be read.
      const mine = await one<{ orders: number; items: number; revenue: string }>(
        db,
        `SELECT (SELECT count(*)::int FROM orders WHERE org_id = 'my-company') AS orders,
                (SELECT count(*)::int FROM order_items WHERE org_id = 'my-company') AS items,
                (SELECT sum(quantity * unit_price)::text FROM order_items WHERE org_id = 'my-company') AS revenue`,
      );
      await setTenant(db, "demo-company");
      const demo = await one<{ revenue: string }>(db, "SELECT sum(quantity * unit_price)::text AS revenue FROM order_items WHERE org_id = 'demo-company'");
      return { ...mine, demo_revenue: demo.revenue };
    });
    expect(counts).toMatchObject({ orders: 234, items: 536 });
    expect((counts as { revenue: string }).revenue).toBe((counts as { demo_revenue: string }).demo_revenue);
  });
});
