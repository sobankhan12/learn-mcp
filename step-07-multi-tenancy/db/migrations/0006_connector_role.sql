-- 0006: the connector role, the only role the Worker logs in as.
--
-- Two roles from now on:
-- - The owner role (neondb_owner) owns the tables and runs these migrations.
--   It can change the schema, so the Worker never uses it.
-- - stockroom_app, made here, is what the Worker connects as (through
--   Hyperdrive). It can read and write business rows and nothing else: it
--   can't create, alter or drop a table, can't TRUNCATE (row-level security
--   doesn't apply to TRUNCATE), and has NOBYPASSRLS, so the policies step 6
--   adds later apply to it.
--
-- Why in SQL and not in the Neon console: a role made in the console, the API
-- or `neon roles create` joins neon_superuser, which carries BYPASSRLS and
-- would silently skip every row-level security policy. A role made with
-- CREATE ROLE gets only what we grant below. test/connector-role.test.ts
-- checks rolbypassrls on every run.
--
-- The password is NOT in this file (it would land in git). The role is made
-- able to log in, but has no password until `npm run neon:set-app-password`
-- sets one from the git-ignored .env.migrate. Roles live in the branch, so a
-- branch made from this one later (step-06-dev, test branches) copies the role
-- and its password.

-- CREATE ROLE has no IF NOT EXISTS, so the DO block makes the file safe on a
-- branch that already has the role. Every attribute is spelled out, so the
-- role's rights are visible here and not left to defaults. NOINHERIT: if
-- anyone ever grants it a powerful role by mistake, it still doesn't get that
-- role's rights without an explicit SET ROLE.
--
-- Why not ALTER ROLE ... NOBYPASSRLS for a role that already exists: on
-- PostgreSQL 16+ only a role that itself has BYPASSRLS may name that
-- attribute in ALTER ROLE, and the owner role on Neon doesn't (it only
-- belongs to neon_superuser, and attributes aren't inherited). So an existing
-- role is checked instead, and the migration fails if it's wrong.
DO $$
DECLARE
  r pg_roles%ROWTYPE;
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app WITH
      LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT
      CONNECTION LIMIT 50;
  END IF;

  SELECT * INTO r FROM pg_roles WHERE rolname = 'stockroom_app';
  IF r.rolbypassrls OR r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication THEN
    RAISE EXCEPTION 'stockroom_app has more rights than a connector role may have (BYPASSRLS, SUPERUSER, CREATEROLE, CREATEDB or REPLICATION). Drop it and run this migration again.';
  END IF;
  IF pg_has_role('stockroom_app', 'neon_superuser', 'MEMBER') THEN
    RAISE EXCEPTION 'stockroom_app is a member of neon_superuser, which bypasses row-level security. It must be made in SQL, not in the Neon console.';
  END IF;
END
$$;

-- Only the owner creates tables. (PostgreSQL 15+ already
-- removes CREATE on public from PUBLIC; written down so it stays that way.)
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

-- Business rows: read and write, row by row. No TRUNCATE, REFERENCES or
-- TRIGGER, and no rights on schema_migrations.
GRANT USAGE ON SCHEMA public TO stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.customers, public.categories, public.products, public.orders, public.order_items
  TO stockroom_app;

-- compare_designs reads the old spreadsheet; nothing writes to it any more.
-- The other staging tables (1NF, 2NF steps) aren't read by any tool.
GRANT USAGE ON SCHEMA staging TO stockroom_app;
GRANT SELECT ON staging.flat_sales TO stockroom_app;

-- Identity columns (customer_id, order_id, ...) draw from their sequence
-- without a separate grant, so no sequence rights are needed for INSERT.
-- No ALTER DEFAULT PRIVILEGES either: a new table gets its grants in the
-- migration that creates it, so the role never gains rights by accident.
