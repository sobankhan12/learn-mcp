-- 0015: year-end sales reports, built by the generate_sales_report Workflow
-- (step 13, WORKFLOWS.md).
--
-- sales_reports: one row per report. Its report_id is also the Workflow
-- instance's ID, so the row and the run are found with the same key. The row
-- is OWNED by the user who started it (started_by, from the verified token)
-- and belongs to their company (org_id). Progress lives here too, because
-- Cloudflare's instance.status() says "running" but not which step is
-- running: every step updates current_step in its own transaction.
--
-- sales_report_parts: the partial totals of each page of orders the Workflow
-- has read. A page writes its rows here instead of returning them from its
-- step, so a step result stays tiny (the 1 MiB limit) and no raw sales data
-- is kept in the Workflow's state. The parts are deleted once the report is
-- saved.

CREATE TABLE public.sales_reports (
  org_id       public.tenant_id NOT NULL,
  report_id    uuid NOT NULL,
  -- The user who asked for it. The Workflow re-checks this user's membership
  -- before it reads anything.
  started_by   text NOT NULL CHECK (length(started_by) BETWEEN 1 AND 128),
  year         integer NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  --   running            the Workflow is reading and adding up
  --   awaiting_approval  the report is saved; an admin must approve it (prompt 5)
  --   published          approved and published
  --   refused            not published: the approver or starter lost the right
  --   expired            nobody approved it in time
  --   failed             a step failed for good; `reason` says which and why
  status       text NOT NULL DEFAULT 'running'
    CHECK (status IN ('running', 'awaiting_approval', 'published', 'refused', 'expired', 'failed')),
  current_step text NOT NULL DEFAULT 'queued' CHECK (length(current_step) BETWEEN 1 AND 64),
  pages_done   integer NOT NULL DEFAULT 0 CHECK (pages_done >= 0),
  pages_total  integer CHECK (pages_total BETWEEN 0 AND 50),
  -- The finished totals (months, top products, top customers), a few KB.
  report       jsonb CHECK (report IS NULL OR octet_length(report::text) <= 65536),
  reason       text CHECK (reason IS NULL OR length(reason) <= 500),
  approved_by  text CHECK (approved_by IS NULL OR length(approved_by) <= 128),
  published_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, report_id)
);

-- "My latest report" and "is a report for this year already running?".
CREATE INDEX sales_reports_by_user ON public.sales_reports (org_id, started_by, created_at DESC);
CREATE INDEX sales_reports_by_year ON public.sales_reports (org_id, year, status);

CREATE TABLE public.sales_report_parts (
  org_id     public.tenant_id NOT NULL,
  report_id  uuid NOT NULL,
  page_no    integer NOT NULL CHECK (page_no BETWEEN 1 AND 50),
  --   month     item_key 'YYYY-MM'
  --   product   item_key the product_id
  --   customer  item_key the customer_id
  dimension  text NOT NULL CHECK (dimension IN ('month', 'product', 'customer')),
  item_key   text NOT NULL CHECK (length(item_key) BETWEEN 1 AND 40),
  sales      numeric(14, 2) NOT NULL CHECK (sales >= 0),
  orders     integer NOT NULL CHECK (orders >= 0),
  units      integer NOT NULL CHECK (units >= 0),
  -- One row per (page, dimension, key): a retried page replaces its own rows
  -- and can never add a second copy.
  PRIMARY KEY (org_id, report_id, page_no, dimension, item_key),
  -- A part can only belong to a report of the same company.
  FOREIGN KEY (org_id, report_id) REFERENCES public.sales_reports (org_id, report_id) ON DELETE CASCADE
);

-- Row-level security, the same as every business table (0007, 0010, 0013, 0014).
ALTER TABLE public.sales_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_reports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.sales_reports
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.sales_report_parts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_report_parts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.sales_report_parts
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The connector role adds reports and moves them through their statuses; it
-- may change only the progress and outcome columns, never who started a
-- report, its company or its year. Parts are scratch space: written, replaced
-- and deleted by the Workflow. Reports are never deleted, and nobody truncates.
GRANT SELECT, INSERT ON public.sales_reports TO stockroom_app;
GRANT UPDATE (status, current_step, pages_done, pages_total, report, reason, approved_by, published_at, updated_at)
  ON public.sales_reports TO stockroom_app;
GRANT SELECT, INSERT, DELETE ON public.sales_report_parts TO stockroom_app;
REVOKE TRUNCATE ON public.sales_reports, public.sales_report_parts FROM PUBLIC, stockroom_app, CURRENT_USER;
