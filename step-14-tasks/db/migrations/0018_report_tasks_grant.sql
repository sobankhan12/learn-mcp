-- 0018: the connector role may write the size a long report plans to read
-- (step 14).
--
-- Migration 0015 grants stockroom_app UPDATE on named columns only, so a new
-- column isn't writable until it is granted too. 0017 added planned_orders,
-- which the Workflow's ask-confirmation step sets. last_year is only ever
-- written by the INSERT (the whole-row INSERT grant covers it) and never
-- changed, so it gets no UPDATE grant.
GRANT UPDATE (planned_orders) ON public.sales_reports TO stockroom_app;
