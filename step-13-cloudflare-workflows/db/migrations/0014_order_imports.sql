-- 0014: bulk order imports (step 12, QUEUES.md).
--
-- bulk_import_orders records one `imports` row and queues the orders in
-- batches. The queue consumer saves each order and records its outcome in
-- `import_items`, in the same transaction, so a message delivered twice
-- never saves an order twice: the second delivery finds the item already
-- there (the primary key) and skips it.
--
-- An ITEM is one order of the import, numbered 1 to N in the order it first
-- appears in the CSV. `csv_lines` says which CSV lines it came from, for the
-- messages the user sees ("lines 14-15").
--
-- Done, failed and pending are counted from import_items, never kept as
-- counters on `imports`, so two consumers running at once can't race on a
-- counter.

CREATE TABLE public.imports (
  import_id   uuid PRIMARY KEY,
  org_id      public.tenant_id NOT NULL,
  -- Who started it, from the verified token (a user ID). The consumer
  -- re-checks this user's membership and role before saving anything.
  started_by  text NOT NULL,
  -- queued: running or finished (finished = every item has an outcome).
  -- stopped: the consumer refused to go on (the user was removed or lost the
  -- admin role); stop_reason says why, and the rest of its items fail.
  status      text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'stopped')),
  stop_reason text CHECK (stop_reason IS NULL OR length(stop_reason) <= 500),
  total_items integer NOT NULL CHECK (total_items BETWEEN 1 AND 500),
  total_lines integer NOT NULL CHECK (total_lines BETWEEN 1 AND 2000),
  batches     integer NOT NULL CHECK (batches BETWEEN 0 AND 10),
  created_at  timestamptz NOT NULL DEFAULT now(),
  -- So import_items can name (org_id, import_id) together: an item can then
  -- never point at another company's import.
  UNIQUE (org_id, import_id)
);

-- get_import_status with no ID: "my most recent import".
CREATE INDEX imports_by_user ON public.imports (org_id, started_by, created_at DESC);

CREATE TABLE public.import_items (
  org_id      public.tenant_id NOT NULL,
  import_id   uuid NOT NULL,
  item        integer NOT NULL CHECK (item BETWEEN 1 AND 500),
  order_number text NOT NULL CHECK (length(order_number) BETWEEN 1 AND 40),
  csv_lines   text NOT NULL CHECK (length(csv_lines) BETWEEN 1 AND 40),
  outcome     text NOT NULL CHECK (outcome IN ('done', 'failed')),
  reason      text CHECK (reason IS NULL OR length(reason) <= 500),
  -- The saved order, for a 'done' item.
  order_id    bigint,
  finished_at timestamptz NOT NULL DEFAULT now(),
  -- The idempotency key: one outcome per item, however often its message is delivered.
  PRIMARY KEY (org_id, import_id, item),
  FOREIGN KEY (org_id, import_id) REFERENCES public.imports (org_id, import_id),
  CHECK (outcome = 'failed' OR reason IS NULL)
);

-- Row-level security, the same as every business table (0007, 0010, 0013).
ALTER TABLE public.imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.imports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.imports
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.import_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.import_items FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.import_items
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The connector role adds imports and items, may stop an import, and may
-- settle an item's outcome inside the transaction that claimed it. Nothing
-- else changes, nothing is deleted, and nobody truncates.
GRANT SELECT, INSERT ON public.imports TO stockroom_app;
GRANT UPDATE (status, stop_reason) ON public.imports TO stockroom_app;
GRANT SELECT, INSERT ON public.import_items TO stockroom_app;
GRANT UPDATE (outcome, reason, order_id) ON public.import_items TO stockroom_app;
REVOKE TRUNCATE ON public.imports, public.import_items FROM PUBLIC, stockroom_app, CURRENT_USER;
