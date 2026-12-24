-- 0019: the outbox of business events (step 15, EVENTS.md).
--
-- An event is written here in the SAME transaction as the change it reports
-- (the transactional outbox pattern): an order that rolls back takes its event
-- with it, and an order that commits can't lose its event, whatever happens to
-- the queue afterwards. events/poll reads this table directly; the events
-- queue sends its rows to webhook subscribers.
--
-- WHY `seq` ISN'T AN IDENTITY COLUMN. Identity numbers are handed out before
-- the commit, so number 6 can become visible before number 5. A client that
-- read 6 would move its bookmark past 5 and never see it. Here each company
-- has one counter row, locked until the transaction ends, so the numbers
-- follow the order of the commits. The lock is always taken LAST in a
-- transaction (src/events/outbox.ts), which keeps it short and avoids deadlocks.

CREATE TABLE public.event_counters (
  org_id   public.tenant_id PRIMARY KEY,
  last_seq bigint NOT NULL DEFAULT 0 CHECK (last_seq >= 0)
);

CREATE TABLE public.events (
  org_id       public.tenant_id NOT NULL,
  -- The event's position in its own company's stream: the cursor.
  seq          bigint NOT NULL CHECK (seq > 0),
  -- The public ID, the same on every route and every retry.
  event_id     uuid NOT NULL DEFAULT gen_random_uuid(),
  name         text NOT NULL CHECK (name ~ '^[a-z_.]{1,64}$'),
  data         jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object' AND octet_length(data::text) <= 8192),
  -- clock_timestamp(), not now(): now() is when the transaction STARTED, which
  -- can be out of order with seq.
  occurred_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- What makes this event the same event, so it can't be written twice:
  -- order.created:<order_id> or sales.threshold_reached:<month>:<target>.
  dedupe_key   text NOT NULL CHECK (length(dedupe_key) BETWEEN 1 AND 200),
  -- The rest of the tenant envelope: who caused it, in which request.
  actor_id     text NOT NULL,
  request_id   uuid NOT NULL,
  -- Empty until the queue has handed it to every subscriber's delivery.
  published_at timestamptz,
  PRIMARY KEY (org_id, seq),
  UNIQUE (org_id, event_id),
  UNIQUE (org_id, dedupe_key)
);

-- "What has not been published yet?" stays quick however long the table gets.
CREATE INDEX events_unpublished ON public.events (org_id, seq) WHERE published_at IS NULL;

-- Row-level security, the same as every business table (0007, 0010, 0014).
ALTER TABLE public.event_counters ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_counters FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.event_counters
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.events
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The Worker adds events and marks them published. What happened can't be
-- rewritten or removed, and nobody truncates.
GRANT SELECT, INSERT ON public.event_counters TO stockroom_app;
GRANT UPDATE (last_seq) ON public.event_counters TO stockroom_app;
GRANT SELECT, INSERT ON public.events TO stockroom_app;
GRANT UPDATE (published_at) ON public.events TO stockroom_app;
REVOKE TRUNCATE ON public.event_counters, public.events FROM PUBLIC, stockroom_app, CURRENT_USER;
