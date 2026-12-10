// Copies the demo company's sample sales into your own company, so the
// account you sign in with sees data in Claude and ChatGPT.
//
//   npm run seed:my-company -- <your-company-id>
//
// Your company ID is the Better Auth organization ID in this step's D1
// database. Sign in to this step's server once (that creates it), then:
//   npx wrangler d1 execute learn-mcp-step-07-auth --remote --command "SELECT id, name FROM organization"
//
// Uses DIRECT_DATABASE_URL from .env.migrate, like the migrations. Runs in
// one transaction, so it copies everything or nothing, and running it twice
// copies nothing new.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";

/** The same rule as the tenant_id domain and step 4's caller check. */
const ORG_ID = /^[A-Za-z0-9_-]{1,128}$/;

export async function seedCompany(connectionString: string, orgId: string): Promise<Record<string, number>> {
  if (!ORG_ID.test(orgId)) throw new Error(`'${orgId}' isn't a company ID: use letters, digits, '_' and '-' only.`);
  if (orgId === "demo-company") throw new Error("That's the demo company itself: give your own company's ID.");

  const sql = await readFile(join(import.meta.dirname, "..", "db", "seed", "copy-demo-company.sql"), "utf8");
  const db = new pg.Client({ connectionString });
  db.on("error", (error) => console.error(`Connection error: ${error.message}`));
  await db.connect();
  try {
    await db.query("BEGIN");
    // The target company travels as a transaction setting, not as text pasted
    // into the SQL, so an odd ID can never change the statements.
    await db.query("SELECT set_config('seed.target_org', $1, true)", [orgId]);
    await db.query(sql);
    const counts = await db.query<{ table: string; rows: number }>(
      `SELECT 'customers' AS table, count(*)::int AS rows FROM public.customers WHERE org_id = $1
       UNION ALL SELECT 'products', count(*)::int FROM public.products WHERE org_id = $1
       UNION ALL SELECT 'orders', count(*)::int FROM public.orders WHERE org_id = $1
       UNION ALL SELECT 'order_items', count(*)::int FROM public.order_items WHERE org_id = $1`,
      [orgId],
    );
    await db.query("COMMIT");
    return Object.fromEntries(counts.rows.map((r) => [r.table, r.rows]));
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await db.end();
  }
}

if (import.meta.main) {
  const orgId = process.argv[2];
  const url = process.env.DIRECT_DATABASE_URL;
  if (!orgId) {
    console.error("Usage: npm run seed:my-company -- <your-company-id>  (see the comment at the top of this file)");
    process.exit(1);
  }
  if (!url || url.includes("replace-with")) {
    console.error("Set DIRECT_DATABASE_URL in .env.migrate first (see env.migrate.example).");
    process.exit(1);
  }
  try {
    // Seed the database the company is placed on (step 7): a dedicated
    // company's rows belong in its own database, never the shared one.
    const placed = new pg.Client({ connectionString: url });
    await placed.connect();
    const binding = await placed
      .query<{ database_binding: string | null }>("SELECT database_binding FROM public.tenants WHERE org_id = $1", [orgId])
      .then((r) => r.rows[0]?.database_binding ?? null)
      .finally(() => placed.end());
    const target = binding ? process.env[`DEDICATED_DATABASE_URL_${binding}`] : url;
    if (!target || target.includes("replace-with")) {
      throw new Error(`Company ${orgId} is placed on ${binding}, but the env file has no DEDICATED_DATABASE_URL_${binding}.`);
    }
    const counts = await seedCompany(target, orgId);
    console.log(`Company ${orgId} (database ${binding ?? "HYPERDRIVE"}) now has:`, counts);
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
}
