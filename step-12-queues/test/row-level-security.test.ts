import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import { withDb } from "../src/db/client";
import { safeErrorSummary } from "../src/tools/errors";
import { withOwnerDb } from "./helpers/owner-db";

// The shape of the protection itself (migration 0007), checked from the
// catalog, plus the gaps row-level security doesn't cover (lesson 19.10).
// The data matrix (test/data-matrix.test.ts) then tries to get past it.

/** Every table with an org_id: the same rule 0007 and the data matrix use. */
const BUSINESS_TABLES = `
  SELECT format('%I.%I', c.table_schema, c.table_name) AS name
  FROM information_schema.columns c
  JOIN information_schema.tables t USING (table_schema, table_name)
  WHERE c.column_name = 'org_id' AND c.table_schema IN ('public', 'staging') AND t.table_type = 'BASE TABLE'
  ORDER BY 1`;

const rows = async <T>(db: Client, sql: string): Promise<T[]> => (await db.query(sql)).rows as T[];

describe("row-level security on every business table", () => {
  it("is enabled and forced, with one tenant policy for every role", async () => {
    const tables = await withOwnerDb(async (db) => {
      const names = (await rows<{ name: string }>(db, BUSINESS_TABLES)).map((r) => r.name);
      return rows<{
        name: string;
        enabled: boolean;
        forced: boolean;
        policies: { name: string; permissive: string; roles: string[]; cmd: string; using: string | null; check: string | null }[];
      }>(
        db,
        `SELECT c.oid::regclass::text AS name, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
                coalesce(json_agg(json_build_object(
                  'name', p.policyname, 'permissive', p.permissive, 'roles', p.roles, 'cmd', p.cmd,
                  'using', p.qual, 'check', p.with_check)) FILTER (WHERE p.policyname IS NOT NULL), '[]') AS policies
         FROM pg_class c
         LEFT JOIN pg_policies p ON format('%I.%I', p.schemaname, p.tablename)::regclass = c.oid
         WHERE c.oid = ANY('{${names.join(",")}}'::regclass[])
         GROUP BY c.oid`,
      );
    });

    expect(tables.length).toBeGreaterThanOrEqual(6);
    // Postgres prints the domain column as (org_id)::text on some tables.
    const expected = /^\(\(?org_id\)?(::text)? = current_setting\('app\.tenant_id'::text, true\)\)$/;
    for (const t of tables) {
      expect(t.enabled, `${t.name}: ENABLE ROW LEVEL SECURITY`).toBe(true);
      expect(t.forced, `${t.name}: FORCE ROW LEVEL SECURITY`).toBe(true);
      // Exactly one policy: a second permissive policy would widen it (policies are OR-ed).
      expect(t.policies, `${t.name}: policies`).toHaveLength(1);
      const [p] = t.policies;
      expect(p, `${t.name}: tenant_isolation`).toMatchObject({ name: "tenant_isolation", permissive: "PERMISSIVE", roles: ["public"], cmd: "ALL" });
      expect(p?.using, `${t.name}: USING`).toMatch(expected);
      expect(p?.check, `${t.name}: WITH CHECK`).toMatch(expected);
    }
  });

  it("fails closed: with no company set, the Worker's role sees no row of any table", async () => {
    const names = await withOwnerDb(async (db) => (await rows<{ name: string }>(db, BUSINESS_TABLES)).map((r) => r.name));
    // One connection, one transaction with no company set; a savepoint per
    // table, so one refused read doesn't end the transaction.
    const seen = await withDb(async (db) => {
      const counts: Record<string, number> = {};
      await db.query("BEGIN READ ONLY");
      try {
        for (const name of names) {
          await db.query("SAVEPOINT t");
          try {
            counts[name] = (await rows<{ n: number }>(db, `SELECT count(*)::int AS n FROM ${name}`))[0]?.n ?? -1;
          } catch (error) {
            // Permission denied (42501) is fine too: the role can't read the table at all.
            if ((error as { code?: string }).code !== "42501") throw error;
            counts[name] = 0;
          }
          await db.query("ROLLBACK TO SAVEPOINT t");
        }
      } finally {
        await db.query("ROLLBACK");
      }
      return counts;
    });
    expect(Object.values(seen).length).toBe(names.length);
    expect(Object.entries(seen).filter(([, n]) => n !== 0)).toEqual([]);
  });
});

describe("what row-level security doesn't cover (lesson 19.10)", () => {
  it("nobody may TRUNCATE a business table: not the Worker's role, not the owner", async () => {
    const allowed = await withOwnerDb((db) =>
      rows<{ name: string; role: string }>(
        db,
        `SELECT t.name, r.role
         FROM (${BUSINESS_TABLES}) AS t
         CROSS JOIN (VALUES ('stockroom_app'), (current_user)) AS r(role)
         WHERE has_table_privilege(r.role, t.name::regclass, 'TRUNCATE')`,
      ),
    );
    expect(allowed).toEqual([]);
  });

  it("the Worker's role can't call a SECURITY DEFINER function in our schemas", async () => {
    const reachable = await withOwnerDb((db) =>
      rows(
        db,
        `SELECT p.oid::regprocedure::text AS name
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname IN ('public', 'staging') AND p.prosecdef
           AND has_function_privilege('stockroom_app', p.oid, 'EXECUTE')`,
      ),
    );
    expect(reachable).toEqual([]);
  });

  it("the Worker's role can't read a view that isn't security_invoker, or any materialized view", async () => {
    const reachable = await withOwnerDb((db) =>
      rows(
        db,
        `SELECT c.oid::regclass::text AS name, c.relkind
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname IN ('public', 'staging')
           AND (c.relkind = 'm' OR (c.relkind = 'v' AND NOT coalesce('security_invoker=true' = ANY (c.reloptions), false)))
           AND has_table_privilege('stockroom_app', c.oid, 'SELECT')`,
      ),
    );
    expect(reachable).toEqual([]);
  });

  it("logs a database error's kind, never the row values in its message", async () => {
    // A unique violation whose detail quotes the row: Key (org_id, email)=(...).
    const error = await withOwnerDb(
      async (db) => {
        try {
          await db.query("INSERT INTO customers (org_id, name, email, city) SELECT org_id, name, email, city FROM customers WHERE org_id = 'demo-company' LIMIT 1");
          return null;
        } catch (e) {
          return e;
        }
      },
      { tenant: "demo-company" },
    ).catch((e: unknown) => e);
    expect(String((error as { detail?: string }).detail)).toContain("@");

    const logged = JSON.stringify(safeErrorSummary(error));
    expect(logged).toContain("23505");
    expect(logged).not.toContain("@");
    expect(logged).not.toContain("demo-company");
  });
});
