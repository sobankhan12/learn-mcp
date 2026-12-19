// Places a company on a tier: the platform operator's job, never a tool's
// (book lesson 18.14). Writes the company's row in the shared tenants table.
//
//   npm run tenant:set-tier -- <orgId> shared
//   npm run tenant:set-tier -- <orgId> dedicated HYPERDRIVE_ENTERPRISE_DEMO "Contract requires its own database"
//   (add :production to the script name for the production databases)
//
// What it checks first:
// - the binding is declared in cloudflare.config.ts (or the Worker couldn't reach it
//   and would refuse the company with a 503), and
// - the env file has DEDICATED_DATABASE_URL_<BINDING>, so the database exists
//   and `npm run neon:migrate:all` keeps it migrated.
//
// It does NOT move data. To move an existing company: copy its rows into the
// dedicated database in one transaction, check the counts, run this, then
// delete its rows from the shared database and prove none are left
// (TENANCY.md, "When a company moves tiers").

import { readFileSync } from "node:fs";
import pg from "pg";

const ID = /^[A-Za-z0-9_-]{1,128}$/;
const BINDING = /^HYPERDRIVE_[A-Z0-9_]{1,60}$/;

export async function setTenantTier(
  sharedUrl: string,
  orgId: string,
  tier: "shared" | "dedicated",
  binding: string | null,
  reason: string | null,
): Promise<void> {
  const db = new pg.Client({ connectionString: sharedUrl });
  await db.connect();
  try {
    await db.query("BEGIN");
    // Row-level security is forced on tenants: set the company for this
    // transaction, as for any business row.
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    await db.query(
      `INSERT INTO public.tenants (org_id, tier, database_binding, reason, updated_at)
       VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (org_id) DO UPDATE
         SET tier = EXCLUDED.tier, database_binding = EXCLUDED.database_binding,
             reason = EXCLUDED.reason, updated_at = now()`,
      [orgId, tier, binding, reason],
    );
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await db.end();
  }
}

if (import.meta.main) {
  const [orgId, tier, binding, reason] = process.argv.slice(2);
  const fail = (message: string): never => {
    console.error(message);
    process.exit(1);
  };
  const shared = process.env.DIRECT_DATABASE_URL;
  if (!shared || shared.includes("replace-with")) fail("Set DIRECT_DATABASE_URL in the env file to the shared database's owner string.");
  if (!orgId || !ID.test(orgId)) fail('Usage: npm run tenant:set-tier -- <orgId> shared | dedicated <HYPERDRIVE_NAME> "<reason>"');
  if (tier === "shared") {
    if (binding) fail("A shared company has no database binding.");
  } else if (tier === "dedicated") {
    if (!binding || !BINDING.test(binding)) fail("A dedicated company needs a binding named like HYPERDRIVE_ENTERPRISE_DEMO.");
    if (!reason) fail("Write down why the company moves (a contract, data residency, its own backups, its size).");
    if (!readFileSync("cloudflare.config.ts", "utf8").includes(`${binding}: bindings.hyperdrive(`)) fail(`${binding} is not a Hyperdrive binding in cloudflare.config.ts.`);
    const url = process.env[`DEDICATED_DATABASE_URL_${binding}`];
    if (!url || url.includes("replace-with")) fail(`Add DEDICATED_DATABASE_URL_${binding} to the env file, so migrations reach that database.`);
  } else {
    fail('The tier is "shared" or "dedicated".');
  }
  try {
    await setTenantTier(shared as string, orgId as string, tier as "shared" | "dedicated", tier === "dedicated" ? (binding as string) : null, reason ?? null);
    console.log(`${orgId} is now ${tier}${tier === "dedicated" ? ` on ${binding}` : ""}. Its next request uses that database.`);
  } catch (error) {
    fail((error as Error).message);
  }
}
