// Applies db/migrations/ to EVERY tenant database: the shared one first, then
// each dedicated (enterprise) database, so all of them always have the same
// numbered migrations (TENANCY.md).
//
//   npm run neon:migrate:all              (dev: reads .env.migrate)
//   npm run neon:migrate:all:production   (reads .env.migrate.production)
//
// Where the databases come from, all as the OWNER role on the direct host:
//   DIRECT_DATABASE_URL                     the shared database
//   DEDICATED_DATABASE_URL_<BINDING>        one per dedicated database, named
//                                           after its Hyperdrive binding, e.g.
//                                           DEDICATED_DATABASE_URL_HYPERDRIVE_ENTERPRISE_DEMO
//
// Before touching a dedicated database it checks the tenants table: a
// company placed on a binding with no URL here would be left on an old
// schema, so the run stops and names it. It stops on the first failure too,
// so a broken migration never spreads past the database it broke.
//
// Each database is migrated by the same migrate() as `npm run neon:migrate`,
// with its own advisory lock and checksums.

import pg from "pg";
import { migrate } from "./migrate.ts";

const PREFIX = "DEDICATED_DATABASE_URL_";

export interface TenantDatabase {
  /** The Hyperdrive binding that reaches it ("HYPERDRIVE" for the shared one). */
  binding: string;
  url: string;
}

/** The dedicated databases named in the environment, sorted by binding. */
export function dedicatedDatabases(environment: NodeJS.ProcessEnv): TenantDatabase[] {
  return Object.entries(environment)
    .filter(([name, url]) => name.startsWith(PREFIX) && url && !url.includes("replace-with"))
    .map(([name, url]) => ({ binding: name.slice(PREFIX.length), url: url as string }))
    .sort((a, b) => a.binding.localeCompare(b.binding));
}

/**
 * The bindings the shared tenants table places companies on. Read as the
 * owner with no company set: on Neon the owner role has BYPASSRLS, so it sees
 * every row. On a Postgres where it doesn't, the policy would hide every row
 * and this check would pass wrongly, so we refuse to guess.
 */
export async function placedBindings(sharedUrl: string): Promise<string[]> {
  const db = new pg.Client({ connectionString: sharedUrl });
  await db.connect();
  try {
    const { rows } = await db.query<{ rolbypassrls: boolean }>("SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user");
    if (!rows[0]?.rolbypassrls) {
      throw new Error("The owner role can't read every tenants row (no BYPASSRLS), so the dedicated databases can't be checked. Run as the Neon owner role.");
    }
    const placed = await db.query<{ database_binding: string }>(
      "SELECT DISTINCT database_binding FROM public.tenants WHERE tier = 'dedicated' ORDER BY 1",
    );
    return placed.rows.map((r) => r.database_binding);
  } finally {
    await db.end();
  }
}

export async function migrateAll(sharedUrl: string, dedicated: TenantDatabase[], log: (line: string) => void = console.log): Promise<void> {
  log("== HYPERDRIVE (shared)");
  await migrate(sharedUrl, undefined, (line) => log(`   ${line}`));

  const missing = (await placedBindings(sharedUrl)).filter((binding) => !dedicated.some((d) => d.binding === binding));
  if (missing.length > 0) {
    throw new Error(
      `The tenants table places companies on ${missing.join(", ")}, but there is no ${PREFIX}<BINDING> for it in this env file. ` +
        "Add the owner's direct connection string for each, then run again.",
    );
  }

  for (const database of dedicated) {
    log(`== ${database.binding} (dedicated)`);
    try {
      await migrate(database.url, undefined, (line) => log(`   ${line}`));
    } catch (error) {
      throw new Error(`${database.binding}: ${(error as Error).message} Later databases were not migrated.`);
    }
  }
  log(`Done: 1 shared and ${dedicated.length} dedicated database(s) are on the same migrations.`);
}

if (import.meta.main) {
  const shared = process.env.DIRECT_DATABASE_URL;
  if (!shared || shared.includes("replace-with")) {
    console.error("Set DIRECT_DATABASE_URL in the env file (see env.migrate.example) to the shared database's direct owner string.");
    process.exit(1);
  }
  try {
    await migrateAll(shared, dedicatedDatabases(process.env));
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
}
