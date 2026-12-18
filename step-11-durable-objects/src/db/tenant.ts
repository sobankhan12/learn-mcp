import type { ServerContext } from "@modelcontextprotocol/server";
import type { Client } from "pg";
import { getTenant } from "../tenant/context";
import { withDb } from "./client";
import { hyperdriveFor } from "./router";

/**
 * The connection forTenant hands to its work, for helpers that take it as a
 * parameter (src/sales/save-order.ts), so they never import the driver.
 */
export type TenantDb = Client;

/** What a tool's queries may know about whose data they touch. */
export interface Tenant {
  /** The caller's company, from the verified token. Use it as $1 in every query. */
  orgId: string;
}

export interface TenantOptions {
  /**
   * Run as a READ ONLY transaction, so even a wrong statement in a read tool
   * can't change anything. Tools that write leave this off.
   */
  readOnly?: boolean;
}

/**
 * The only way a tool reaches the business database (book lesson 19.9).
 *
 *   const rows = await forTenant(ctx, (db, { orgId }) => db.query(SQL, [orgId]));
 *
 * It opens a transaction on the company's database (the shared one, or its
 * own for a dedicated company: see src/db/router.ts), sets the company for that transaction only, runs
 * the tool's queries and commits (or rolls back on any error):
 *
 *   BEGIN
 *   SELECT set_config('app.tenant_id', $1, true)   -- $1 = the token's company
 *   ... the tool's queries ...
 *   COMMIT
 *
 * - The company comes from getTenant(ctx): the verified token, never a tool
 *   argument. It is sent as a parameter, never pasted into the SQL.
 * - The last `true` makes the setting local to the transaction. Hyperdrive
 *   lends this connection to another request once we commit, maybe another
 *   company's; a plain SET would still be there for it.
 * - Row-level security (migration 0007) compares every row's org_id with this
 *   setting. Outside forTenant nothing is set, and every query sees no rows.
 *
 * Tools still write org_id = $1 in their queries as well: the policy is the
 * second guard, not the only one (see test/query-org-filter.test.ts).
 */
export async function forTenant<T>(
  ctx: Pick<ServerContext, "http">,
  work: (db: Client, tenant: Tenant) => Promise<T>,
  options: TenantOptions = {},
): Promise<T> {
  // The tenant router already chose the database (shared or the company's
  // own); the transaction below is the same either way.
  const { orgId, database } = getTenant(ctx);
  return withDb(async (db) => {
    await db.query(options.readOnly ? "BEGIN READ ONLY" : "BEGIN");
    try {
      await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      const result = await work(db, { orgId });
      await db.query("COMMIT");
      return result;
    } catch (error) {
      // If the connection itself broke, ROLLBACK fails too; the original
      // error is the one worth reporting.
      await db.query("ROLLBACK").catch(() => {});
      throw error;
    }
  }, hyperdriveFor(database));
}
