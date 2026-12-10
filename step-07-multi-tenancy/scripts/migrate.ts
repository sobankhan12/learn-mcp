// Applies the numbered SQL files in db/migrations/ to a Neon database, in
// order, once each.
//
//   npm run neon:migrate      (reads DIRECT_DATABASE_URL from .env.migrate)
//
// Why our own runner instead of a migration library: it is short enough to
// read in one sitting, it adds no dependency, the migrations stay plain SQL,
// and the tests call the same migrate() function, so the test database and
// production always get the same schema.
//
// How it stays safe:
// - Files run in name order (0001_, 0002_, ...), each in its own transaction:
//   a file either applies completely or not at all.
// - schema_migrations records each applied file and a checksum of its text.
//   If an applied file was edited later, the run stops: change the schema with
//   a new file instead, so every database ends up the same.
// - A Postgres advisory lock stops two runs from applying the same file at
//   once. Advisory locks belong to a session, so this needs the *direct*
//   connection string, not the pooled one the Worker uses.
//
// - Row-level security is forced from 0007 on. A migration that reads or
//   writes business rows sets the company first, in the same transaction:
//     SELECT set_config('app.tenant_id', '<company id>', true);
//   (On Neon the owner role also has BYPASSRLS, so it would see every row
//   anyway; setting the company keeps a migration correct on any Postgres
//   and makes clear which company's rows it means to touch.)
//
// Runs in Node (Node 24 runs TypeScript directly), never inside the Worker.

import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";

/** Any fixed number: every run of this script asks for the same lock. */
const LOCK_ID = 5_050_505;

const FILE_NAME = /^\d{4}_[a-z0-9_]+\.sql$/;

export async function migrate(
  connectionString: string,
  dir = join(import.meta.dirname, "..", "db", "migrations"),
  log: (line: string) => void = console.log,
): Promise<string[]> {
  const files = (await readdir(dir)).filter((name) => name.endsWith(".sql")).sort();
  const badName = files.find((name) => !FILE_NAME.test(name));
  if (badName) throw new Error(`${badName}: migration files must be named like 0001_create_tables.sql`);

  const db = new pg.Client({ connectionString });
  db.on("error", (error) => log(`Connection error: ${error.message}`));
  await db.connect();
  try {
    await db.query("SELECT pg_advisory_lock($1)", [LOCK_ID]);
    await db.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        name       text PRIMARY KEY,
        checksum   text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);

    const applied = new Map(
      (await db.query<{ name: string; checksum: string }>("SELECT name, checksum FROM public.schema_migrations")).rows.map(
        (row) => [row.name, row.checksum],
      ),
    );

    const ran: string[] = [];
    for (const name of files) {
      const sql = await readFile(join(dir, name), "utf8");
      const checksum = createHash("sha256").update(sql).digest("hex");
      const previous = applied.get(name);
      if (previous !== undefined) {
        if (previous !== checksum) {
          throw new Error(`${name} was changed after it was applied. Undo the edit and add a new migration file instead.`);
        }
        continue;
      }

      log(`Applying ${name} ...`);
      await db.query("BEGIN");
      try {
        await db.query(sql);
        await db.query("INSERT INTO public.schema_migrations (name, checksum) VALUES ($1, $2)", [name, checksum]);
        await db.query("COMMIT");
      } catch (error) {
        await db.query("ROLLBACK");
        throw new Error(`${name} failed and was rolled back: ${(error as Error).message}`);
      }
      ran.push(name);
    }

    log(ran.length === 0 ? "Nothing to apply: the database is up to date." : `Applied ${ran.length} migration(s).`);
    return ran;
  } finally {
    // Ending the session also releases the advisory lock.
    await db.end();
  }
}

// Run as a script (npm run neon:migrate), not when imported by the tests.
if (import.meta.main) {
  const url = process.env.DIRECT_DATABASE_URL;
  if (!url || url.includes("replace-with")) {
    console.error("Set DIRECT_DATABASE_URL in .env.migrate (see env.migrate.example) to the branch's direct connection string.");
    process.exit(1);
  }
  try {
    await migrate(url);
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
}
