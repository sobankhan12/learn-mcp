// Shows which database a company's data lives in, and proves where its
// queries went: the platform operator's check, never a tool's.
//
//   npm run tenant:where -- <orgId>              (dev databases)
//   npm run tenant:where:production -- <orgId>   (the deployed server's)
//
// For the company it prints:
// - its placement: the tenants row (no row means the shared database), and
// - for the shared database AND every dedicated one: how many of the
//   company's customers and orders are there, and its newest order.
//
// How to use it as proof: create an order in Claude or ChatGPT (create_order,
// with an order number you'll recognise), then run this. The new order must
// appear in exactly one database, the one the placement names, and the
// company's rows must be absent from every other database.
//
// Connects as each database's owner (BYPASSRLS on Neon, so it can count any
// company's rows); prints no connection string or password.

import pg from "pg";
import { dedicatedDatabases, type TenantDatabase } from "./migrate-all.ts";

const ID = /^[A-Za-z0-9_-]{1,128}$/;

async function inDatabase<T>(url: string, work: (db: pg.Client) => Promise<T>): Promise<T> {
  const db = new pg.Client({ connectionString: url });
  await db.connect();
  try {
    return await work(db);
  } finally {
    await db.end();
  }
}

if (import.meta.main) {
  const orgId = process.argv[2] ?? "";
  const shared = process.env.DIRECT_DATABASE_URL;
  if (!ID.test(orgId)) {
    console.error("Usage: npm run tenant:where[:production] -- <orgId>");
    process.exit(1);
  }
  if (!shared || shared.includes("replace-with")) {
    console.error("Set DIRECT_DATABASE_URL in the env file first (see env.migrate.example).");
    process.exit(1);
  }

  const placement = await inDatabase(shared, async (db) => {
    const { rows } = await db.query<{ tier: string; database_binding: string | null; reason: string | null }>(
      "SELECT tier, database_binding, reason FROM public.tenants WHERE org_id = $1",
      [orgId],
    );
    return rows[0] ?? { tier: "shared", database_binding: null, reason: "(no tenants row: shared by default)" };
  });
  const expected = placement.database_binding ?? "HYPERDRIVE";
  console.log(`Company ${orgId}: tier ${placement.tier}, database ${expected}. ${placement.reason ?? ""}`);

  const databases: TenantDatabase[] = [{ binding: "HYPERDRIVE", url: shared }, ...dedicatedDatabases(process.env)];
  const table = [];
  for (const { binding, url } of databases) {
    const row = await inDatabase(url, async (db) => {
      const { rows } = await db.query<{ customers: number; orders: number; newest: string | null }>(
        `SELECT (SELECT count(*)::int FROM public.customers WHERE org_id = $1) AS customers,
                (SELECT count(*)::int FROM public.orders WHERE org_id = $1) AS orders,
                (SELECT order_number || ' (' || order_date || ')' FROM public.orders WHERE org_id = $1 ORDER BY order_id DESC LIMIT 1) AS newest`,
        [orgId],
      );
      return rows[0]!;
    });
    table.push({
      database: binding,
      "should hold it": binding === expected ? "yes" : "no",
      customers: row.customers,
      orders: row.orders,
      "newest order": row.newest ?? "-",
    });
  }
  console.table(table);

  if (orgId === "demo-company") {
    console.log("demo-company is the sample data the migrations put in EVERY database (the seed copies it), so it is everywhere by design.");
    process.exit(0);
  }
  const misplaced = table.filter((r) => r["should hold it"] === "no" && (r.customers > 0 || r.orders > 0));
  if (misplaced.length > 0) {
    console.error(`PROBLEM: this company has rows in ${misplaced.map((r) => r.database).join(", ")}, which it isn't placed on.`);
    process.exit(2);
  }
  console.log(`OK: the company's rows are only in ${expected}.`);
}
