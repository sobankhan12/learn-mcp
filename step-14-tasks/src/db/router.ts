import { env } from "cloudflare:workers";
import { z } from "zod";
import { withDb } from "./client";

/**
 * The tenant router (step 7): which database holds a company's data.
 *
 *   shared tier     -> HYPERDRIVE, the shared Neon database, where row-level
 *                      security keeps companies apart
 *   dedicated tier  -> HYPERDRIVE_<NAME>, a Hyperdrive config pointing at the
 *                      company's own Neon database (the enterprise tier)
 *
 * The placement is read once per request, in resolveTenant(), and travels in
 * the tenant context. forTenant() then opens the transaction on that database.
 * Tools never see any of this: they call forTenant() and run the same SQL
 * whichever database it reaches. Inside a dedicated database row-level
 * security still applies, with the same transaction-local company, so the
 * code path is identical.
 */

/** The shared database's binding, as named in cloudflare.config.ts. */
export const SHARED_DATABASE = "HYPERDRIVE";

/** A Hyperdrive binding name: HYPERDRIVE, or HYPERDRIVE_<UPPER_CASE>. */
export const databaseBindingSchema = z.string().regex(/^HYPERDRIVE(_[A-Z0-9_]{1,60})?$/);

export const placementSchema = z.object({
  tier: z.enum(["shared", "dedicated"]),
  database: databaseBindingSchema,
});
export type Placement = z.infer<typeof placementSchema>;

/**
 * The Hyperdrive binding with this name, or an error. Only names that look
 * like a Hyperdrive binding are looked up, and the value must really be one
 * (it has a connectionString), so a bad tenants row can't point the Worker at
 * some other binding such as the auth database.
 */
export function hyperdriveFor(database: string): Hyperdrive {
  const name = databaseBindingSchema.parse(database);
  const binding: unknown = (env as unknown as Record<string, unknown>)[name];
  if (typeof binding !== "object" || binding === null || typeof (binding as { connectionString?: unknown }).connectionString !== "string") {
    throw new UnboundDatabaseError(name);
  }
  return binding as Hyperdrive;
}

/** True if this Worker has a Hyperdrive binding with this name. */
export function isBound(database: string): boolean {
  try {
    hyperdriveFor(database);
    return true;
  } catch {
    return false;
  }
}

/** A tenants row names a binding this Worker doesn't have. Never fall back to shared. */
export class UnboundDatabaseError extends Error {
  constructor(readonly database: string) {
    super(`No Hyperdrive binding named ${database} in this Worker. Add it to cloudflare.config.ts, or fix the company's row in the tenants table.`);
  }
}

const PLACEMENT_SQL = "SELECT tier, database_binding FROM public.tenants WHERE org_id = $1";

/**
 * Where a company's data lives, read from the tenants table in the SHARED
 * database. The company is set for this read-only transaction, so row-level
 * security lets the Worker read only that company's own row. No row means
 * shared: every company starts there.
 */
export async function placementOf(orgId: string): Promise<Placement> {
  const row = await withDb(async (db) => {
    await db.query("BEGIN READ ONLY");
    try {
      await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      const result = await db.query<{ tier: string; database_binding: string | null }>(PLACEMENT_SQL, [orgId]);
      await db.query("COMMIT");
      return result.rows[0];
    } catch (error) {
      await db.query("ROLLBACK").catch(() => {});
      throw error;
    }
  }, hyperdriveFor(SHARED_DATABASE));

  if (!row || row.tier === "shared") return { tier: "shared", database: SHARED_DATABASE };
  return placementSchema.parse({ tier: row.tier, database: row.database_binding });
}
