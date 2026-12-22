-- 0013: each company's own sales playbook (step 10).
--
-- The server fills the company-playbook skill from this row: the company's
-- sales targets, its product terms and its sign-off steps. An admin writes it
-- with update_company_playbook. It is plain data: the skill quotes it, and
-- nothing in it is ever an instruction to the model.
--
-- One row per company, no shared default: a company with no row (or an empty
-- one) has no company-playbook skill.
--
--   monthly_sales_target  in the company's currency (company_settings.currency)
--   yearly_sales_target   the same, for the company's fiscal year
--   product_terms         [{"term": "...", "meaning": "..."}], at most 10
--   sign_off_steps        ["...", "..."], in order, at most 10
--
-- The lists are short, always read and replaced whole, and never searched or
-- joined, so they are jsonb here rather than tables of their own. The tool
-- checks every length; the checks below are a backstop against a huge row.

CREATE TABLE public.company_playbooks (
  org_id               public.tenant_id PRIMARY KEY,
  monthly_sales_target numeric(14, 2) CHECK (monthly_sales_target > 0),
  yearly_sales_target  numeric(14, 2) CHECK (yearly_sales_target > 0),
  product_terms        jsonb NOT NULL DEFAULT '[]'
    CHECK (CASE WHEN jsonb_typeof(product_terms) = 'array' THEN jsonb_array_length(product_terms) <= 10 ELSE false END),
  sign_off_steps       jsonb NOT NULL DEFAULT '[]'
    CHECK (CASE WHEN jsonb_typeof(sign_off_steps) = 'array' THEN jsonb_array_length(sign_off_steps) <= 10 ELSE false END),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  -- Who changed it last, from the verified token (a user ID, not a name).
  updated_by           text NOT NULL,
  CHECK (octet_length(product_terms::text) + octet_length(sign_off_steps::text) <= 32768)
);

-- Row-level security, the same as every business table (0007, 0008, 0010).
ALTER TABLE public.company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_playbooks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.company_playbooks
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- As for company_settings: no DELETE, and no TRUNCATE for anyone.
GRANT SELECT, INSERT, UPDATE ON public.company_playbooks TO stockroom_app;
REVOKE TRUNCATE ON public.company_playbooks FROM PUBLIC, stockroom_app, CURRENT_USER;
