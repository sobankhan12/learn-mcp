-- 0007: row-level security on every business table (book lessons 19.8, 19.9).
--
-- Until now, each query kept to one company only because its WHERE clause
-- said org_id = $1. One forgotten filter would show every company's rows.
-- From here the database checks too: every table with an org_id gets
--
-- - ENABLE ROW LEVEL SECURITY: policies decide which rows a query can see.
-- - FORCE ROW LEVEL SECURITY: the policies apply to the table's OWNER as well.
--   Without FORCE the owner (which runs the migrations and the seed script)
--   would skip them silently, and so would the Worker if it were ever
--   connected as the owner by mistake.
-- - One policy, tenant_isolation, for ALL commands and every role (TO PUBLIC,
--   not only stockroom_app):
--     USING      which existing rows a SELECT, UPDATE or DELETE can see
--     WITH CHECK which rows an INSERT or UPDATE may write
--   Both compare org_id with current_setting('app.tenant_id', true). The
--   `true` means "return NULL if it isn't set" instead of an error, and
--   org_id = NULL is never true, so a query with no company set sees no rows
--   and can write none: it fails closed.
--
-- The company is set per transaction with
--   SELECT set_config('app.tenant_id', $1, true)
-- (the last `true` = local to this transaction), by forTenant() in the Worker
-- (src/db/tenant.ts) and by the seed script. A plain SET would stay on the
-- pooled connection and leak into the next request (lesson 19.9).
--
-- A migration that reads or writes business rows must now set the company
-- first in the same way, because FORCE applies to the owner too.

DO $$
DECLARE
  t regclass;
BEGIN
  -- Every table in our schemas with an org_id column, so a business table
  -- can't be left out of this list by mistake. The data matrix test
  -- (test/data-matrix.test.ts) finds tables the same way, and the policy
  -- check (test/row-level-security.test.ts) fails for any table that has an
  -- org_id but no forced policy, so a table added later must get one too.
  FOR t IN
    SELECT format('%I.%I', c.table_schema, c.table_name)::regclass
    FROM information_schema.columns c
    JOIN information_schema.tables tb USING (table_schema, table_name)
    WHERE c.column_name = 'org_id' AND c.table_schema IN ('public', 'staging') AND tb.table_type = 'BASE TABLE'
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      $p$CREATE POLICY tenant_isolation ON %s
           AS PERMISSIVE FOR ALL TO PUBLIC
           USING (org_id = current_setting('app.tenant_id', true))
           WITH CHECK (org_id = current_setting('app.tenant_id', true))$p$,
      t);
  END LOOP;
END
$$;

-- What row-level security doesn't cover (lesson 19.10).

-- 1. TRUNCATE empties a table without looking at a single row, so no policy
--    applies to it. Nobody gets it: not the connector role (it never had
--    it), not PUBLIC, and not the owner either. An owner may revoke its own
--    rights; a migration that really needs TRUNCATE must grant it back
--    explicitly, in a reviewed file.
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public, staging FROM PUBLIC, stockroom_app, CURRENT_USER;
-- And for tables the owner creates later.
ALTER DEFAULT PRIVILEGES IN SCHEMA public, staging REVOKE TRUNCATE ON TABLES FROM PUBLIC, CURRENT_USER;

-- 2. A SECURITY DEFINER function runs as its owner. If the connector role
--    could call one, it would run as the table owner, and a function that
--    sets no company, or a different one, could reach rows the caller can't.
--    Functions in our schemas are callable by nobody unless a migration
--    grants it on purpose. (There are none today; this covers future ones.)
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public, staging FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA public, staging REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- 3. A view runs its query as the view's owner unless it is created
--    WITH (security_invoker = true), and a materialized view is a stored
--    copy with no row-level security at all. There are none today, and the
--    connector role has rights only on the tables 0006 named, so it can't
--    read any new view by default. test/row-level-security.test.ts fails if
--    it ever can read a view that isn't security_invoker, or any
--    materialized view, or call a SECURITY DEFINER function.
