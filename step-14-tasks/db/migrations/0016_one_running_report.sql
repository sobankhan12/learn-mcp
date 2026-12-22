-- 0016: at most one report being BUILT per company and year (step 13).
--
-- start_sales_report checks for a running report first, but two calls at the
-- same moment could both pass that check. This index makes the database the
-- judge: the second INSERT fails with a unique violation, and the tool answers
-- "a report for this year is already being built". Reports that finished
-- (awaiting approval, published, failed ...) don't count, so a year can be
-- reported on again later.
CREATE UNIQUE INDEX sales_reports_one_running
  ON public.sales_reports (org_id, year)
  WHERE status = 'running';
