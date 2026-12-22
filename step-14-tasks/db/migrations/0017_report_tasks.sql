-- 0017: sales reports as MCP tasks (step 14, TASKS.md).
--
-- Three things the task needs from the report's row:
--
--   last_year           a report can now cover more than one year, from
--                       `year` to `last_year` (inclusive; NULL means the one
--                       year). At most 3 years, so a report stays inside the
--                       Workflow's page limit.
--   planned_orders      how many orders the report will read, counted by the
--                       plan-pages step, so the confirmation can state the size.
--   needs_confirmation  a report of more than 12 months waits for the user to
--                       confirm its size (the task's input_required).
--   cancelled           stopped before it was built: cancelled by the user or
--                       an admin, declined at the confirmation, nobody
--                       confirmed in time, or the user was removed while it
--                       waited. `reason` says which.
--
-- Additive only: every existing row stays valid, and the status check below
-- only gains values, so step 13's code reading this database still works.

ALTER TABLE public.sales_reports
  ADD COLUMN last_year integer,
  ADD COLUMN planned_orders integer CHECK (planned_orders IS NULL OR planned_orders >= 0);

ALTER TABLE public.sales_reports
  ADD CONSTRAINT sales_reports_last_year_check
  CHECK (last_year IS NULL OR (last_year >= year AND last_year <= year + 2));

ALTER TABLE public.sales_reports DROP CONSTRAINT sales_reports_status_check;
ALTER TABLE public.sales_reports
  ADD CONSTRAINT sales_reports_status_check
  CHECK (status IN ('running', 'needs_confirmation', 'awaiting_approval', 'published', 'refused', 'expired', 'failed', 'cancelled'));

-- A report waiting for its size to be confirmed is still in progress, so it
-- also blocks a second report starting from the same year (migration 0016's
-- rule, widened).
DROP INDEX public.sales_reports_one_running;
CREATE UNIQUE INDEX sales_reports_one_running
  ON public.sales_reports (org_id, year)
  WHERE status IN ('running', 'needs_confirmation');
