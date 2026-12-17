-- 0008: the tenants table, which says where each company's data lives
-- (step 7, TENANCY.md).
--
--   tier = 'shared'     the company's rows are in the shared database, kept
--                       apart by row-level security. database_binding is NULL.
--   tier = 'dedicated'  the company has its own Neon database (the enterprise
--                       tier). database_binding names the Worker's Hyperdrive
--                       binding that reaches it, e.g. HYPERDRIVE_ENTERPRISE_DEMO.
--
-- A company with no row is shared: every new company starts there, and only
-- the platform operator moves one, with a written reason
-- (npm run tenant:set-tier). The Worker only reads this table.
--
-- The table is read from the SHARED database only. Every tenant database gets
-- the same numbered migrations, so a dedicated database has an empty copy of
-- it too; nothing reads that copy.
--
-- The binding is a name, never a connection string: no secret is stored here,
-- and the Worker can only reach databases that wrangler.jsonc binds.

CREATE TABLE public.tenants (
  org_id           public.tenant_id PRIMARY KEY,
  tier             text NOT NULL DEFAULT 'shared' CHECK (tier IN ('shared', 'dedicated')),
  database_binding text CHECK (database_binding ~ '^HYPERDRIVE_[A-Z0-9_]{1,60}$'),
  -- Why the company moved (a contract, data residency, its own backups, its
  -- size). Required for a dedicated company, so no move goes unexplained.
  reason           text CHECK (length(reason) BETWEEN 1 AND 500),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CHECK (
    (tier = 'shared' AND database_binding IS NULL)
    OR (tier = 'dedicated' AND database_binding IS NOT NULL AND reason IS NOT NULL)
  )
);

COMMENT ON TABLE public.tenants IS
  'Where each company''s data lives. No row = shared. Read by the tenant router (src/db/router.ts).';

-- Row-level security, the same as every business table (0007): a request can
-- read only its own company's row. 0007's loop ran before this table existed,
-- so it gets its policy here.
ALTER TABLE public.tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.tenants
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The Worker reads its own company's placement and nothing else. Only the
-- operator (the owner role, through scripts/set-tenant-tier.ts) writes it, so
-- a bug in a tool can never move a company to another database.
GRANT SELECT ON public.tenants TO stockroom_app;
