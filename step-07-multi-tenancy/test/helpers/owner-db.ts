import { env } from "cloudflare:workers";
import { Client } from "pg";

/**
 * A connection to this run's test branch as the OWNER role, for tests only.
 *
 * The Worker connects as stockroom_app (through HYPERDRIVE), which can't
 * change the schema or write the staging tables. Tests that seed a company's
 * data or check the schema's own constraints act as the owner, the same role
 * the migration and seed scripts use. Tool code never imports this file.
 *
 * Row-level security is FORCEd (migration 0007), so the owner sees no rows
 * either until a company is set. Pass a company to run `work` in a
 * transaction as that company (committed at the end), the same way forTenant
 * and the seed script do:
 *
 *   await withOwnerDb((db) => db.query("SELECT ..."), { tenant: "demo-company" });
 */
export async function withOwnerDb<T>(
  work: (db: Client) => Promise<T>,
  options: { tenant?: string; database?: "shared" | "dedicated" } = {},
): Promise<T> {
  // "dedicated" is the test stand-in for the enterprise company's own database.
  const urls = env as Env & { TEST_OWNER_DATABASE_URL: string; TEST_DEDICATED_OWNER_DATABASE_URL: string };
  const url = options.database === "dedicated" ? urls.TEST_DEDICATED_OWNER_DATABASE_URL : urls.TEST_OWNER_DATABASE_URL;
  const db = new Client({ connectionString: url });
  db.on("error", () => {});
  await db.connect();
  try {
    if (options.tenant === undefined) return await work(db);
    await db.query("BEGIN");
    try {
      await db.query("SELECT set_config('app.tenant_id', $1, true)", [options.tenant]);
      const result = await work(db);
      await db.query("COMMIT");
      return result;
    } catch (error) {
      await db.query("ROLLBACK").catch(() => {});
      throw error;
    }
  } finally {
    await db.end().catch(() => {});
  }
}

/** Sets the company for the rest of the current transaction. */
export async function setTenant(db: Client, orgId: string): Promise<void> {
  await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
}
