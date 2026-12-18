import { describe, expect, it } from "vitest";
import { withDb } from "../src/db/client";

// Runs inside the Workers runtime against this run's own Neon branch (see
// test/neon-branch.ts), through the same withDb() the tools use.
describe("the Neon connection", () => {
  it("reaches Postgres from the Worker", async () => {
    const version = await withDb(async (db) => (await db.query<{ v: string }>("SELECT version() AS v")).rows[0]?.v);
    expect(version).toMatch(/^PostgreSQL/);
  });

  it("finds the migrations table the runner keeps", async () => {
    const exists = await withDb(
      async (db) => (await db.query<{ t: string | null }>("SELECT to_regclass('public.schema_migrations')::text AS t")).rows[0]?.t,
    );
    expect(exists).toBe("schema_migrations");
  });

  it("fails cleanly on a bad statement and still closes the connection", async () => {
    await expect(withDb((db) => db.query("SELECT * FROM no_such_table"))).rejects.toThrow(/no_such_table/);
    // A later call still works: the failed one didn't leave anything broken.
    expect(await withDb(async (db) => (await db.query("SELECT 1 AS one")).rows[0])).toEqual({ one: 1 });
  });
});
