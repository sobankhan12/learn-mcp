import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import { withDb } from "../src/db/client";

// The Worker's own connection (HYPERDRIVE, as in production) must be the
// least-privilege connector role from migration 0006: it reads and writes
// rows, and can't change the schema or skip row-level security.

const one = async <T>(db: Client, sql: string): Promise<T> => (await db.query(sql)).rows[0] as T;

// Runs a statement in a transaction that is always rolled back, so a test
// that expects a refusal leaves nothing behind even if it wrongly succeeds.
const inRollback = (sql: string) =>
  withDb(async (db) => {
    await db.query("BEGIN");
    try {
      await db.query(sql);
    } finally {
      await db.query("ROLLBACK");
    }
  });

describe("the connector role the Worker uses", () => {
  it("is stockroom_app, not the owner", async () => {
    const row = await withDb((db) => one<{ user: string }>(db, "SELECT current_user AS user"));
    expect(row.user).toBe("stockroom_app");
  });

  it("has no BYPASSRLS, so row-level security policies apply to it", async () => {
    const row = await withDb((db) =>
      one<{ rolbypassrls: boolean }>(db, "SELECT rolbypassrls FROM pg_roles WHERE rolname = 'stockroom_app'"),
    );
    // If this fails, the role was probably made in the Neon console or API,
    // which adds neon_superuser and BYPASSRLS. Make it in SQL (0006) instead.
    expect(row.rolbypassrls).toBe(false);
  });

  it("has no other admin attributes and isn't in neon_superuser", async () => {
    const row = await withDb((db) =>
      one<Record<string, boolean>>(
        db,
        `SELECT rolsuper, rolcreaterole, rolcreatedb, rolreplication,
                pg_has_role('stockroom_app', 'neon_superuser', 'MEMBER') AS in_neon_superuser
           FROM pg_roles WHERE rolname = 'stockroom_app'`,
      ),
    );
    expect(row).toEqual({ rolsuper: false, rolcreaterole: false, rolcreatedb: false, rolreplication: false, in_neon_superuser: false });
  });

  it("can read and write business rows", async () => {
    const rights = await withDb((db) =>
      one<Record<string, boolean>>(
        db,
        `SELECT has_table_privilege('public.orders', 'SELECT') AS read_orders,
                has_table_privilege('public.orders', 'INSERT') AS insert_orders,
                has_table_privilege('public.order_items', 'UPDATE') AS update_items,
                has_table_privilege('public.order_items', 'DELETE') AS delete_items,
                has_table_privilege('staging.flat_sales', 'SELECT') AS read_spreadsheet`,
      ),
    );
    expect(Object.values(rights).every(Boolean)).toBe(true);
  });

  it("can't change the schema", async () => {
    await expect(inRollback("CREATE TABLE public.not_allowed (id int)")).rejects.toThrow(/permission denied/);
    await expect(inRollback("ALTER TABLE public.orders ADD COLUMN not_allowed int")).rejects.toThrow(/must be owner/);
    await expect(inRollback("DROP TABLE public.order_items")).rejects.toThrow(/must be owner/);
  });

  it("can't TRUNCATE, which row-level security wouldn't stop", async () => {
    await expect(inRollback("TRUNCATE public.order_items")).rejects.toThrow(/permission denied/);
  });

  it("can't touch the migrations table or write the old spreadsheet", async () => {
    await expect(inRollback("SELECT * FROM public.schema_migrations")).rejects.toThrow(/permission denied/);
    await expect(inRollback("DELETE FROM staging.flat_sales")).rejects.toThrow(/permission denied/);
  });
});
