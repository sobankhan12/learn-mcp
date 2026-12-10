-- 0010: each company's own settings (step 7, book lesson 19.11).
--
-- One row per company. There is no shared default: a company with no row has
-- no settings yet, and get_company_settings says so (an admin sets them with
-- update_company_settings). Code reads these values; the model never guesses
-- them.
--
--   currency                  ISO 4217 code the company reports in, e.g. PKR
--   fiscal_year_start_month   1 = January ... 7 = July (Pakistan's fiscal year)
--   sales_threshold           an order at or above this amount, in the
--                             company's currency, counts as a large sale
--
-- Workers KV caches a copy per company (src/settings/settings.ts); this
-- table is the source of truth.

CREATE TABLE public.company_settings (
  org_id                  public.tenant_id PRIMARY KEY,
  currency                text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start_month smallint NOT NULL CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  sales_threshold         numeric(14, 2) NOT NULL CHECK (sales_threshold >= 0),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  -- Who changed them last, from the verified token (a user ID, not a name).
  updated_by              text NOT NULL
);

-- Row-level security, the same as every business table (0007, 0008).
ALTER TABLE public.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.company_settings
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The Worker reads and writes its own company's row. No DELETE: settings are
-- changed, never removed by a tool. No TRUNCATE for anyone, the owner
-- included (lesson 19.10; 0009 explains why the owner needs naming here).
GRANT SELECT, INSERT, UPDATE ON public.company_settings TO stockroom_app;
REVOKE TRUNCATE ON public.company_settings FROM PUBLIC, stockroom_app, CURRENT_USER;

-- The demo company's settings, so the demo data has them too.
SELECT set_config('app.tenant_id', 'demo-company', true);
INSERT INTO public.company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by)
VALUES ('demo-company', 'PKR', 7, 100000.00, 'migration-0010');
