-- Copies the demo company's sales into another company, so a real signed-in
-- account has data to ask about. Run by scripts/seed-my-company.ts, which
-- sets seed.target_org for this transaction first.
--
-- Safe to run twice: every insert skips rows the company already has (by
-- their natural keys: email, category name, product name, order number).
-- New companies get new ids; rows are matched by those natural keys. The flat
-- spreadsheet (for compare_designs) is copied only if the company has none.
--
-- Row-level security (migration 0007) is FORCEd, so it applies to the owner
-- who runs this too: a transaction sees only the company in app.tenant_id.
-- So the copy works in two halves, like any code that touches two companies:
--   1. as the demo company, read its rows into temporary tables (a temporary
--      table belongs to this session only and has no policy);
--   2. as the target company, insert from those temporary tables.
-- Both settings are local to the transaction (set_config(..., true)).

-- 1. Read the demo company's rows.
SELECT set_config('app.tenant_id', 'demo-company', true);

DROP TABLE IF EXISTS pg_temp.seed_customers, pg_temp.seed_categories, pg_temp.seed_products,
  pg_temp.seed_orders, pg_temp.seed_items, pg_temp.seed_flat;

CREATE TEMP TABLE seed_customers ON COMMIT DROP AS
  SELECT name, email, city FROM public.customers WHERE org_id = 'demo-company';

CREATE TEMP TABLE seed_categories ON COMMIT DROP AS
  SELECT name FROM public.categories WHERE org_id = 'demo-company';

CREATE TEMP TABLE seed_products ON COMMIT DROP AS
  SELECT p.name, c.name AS category, p.list_price, p.description
  FROM public.products AS p
  JOIN public.categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
  WHERE p.org_id = 'demo-company';

CREATE TEMP TABLE seed_orders ON COMMIT DROP AS
  SELECT o.order_number, c.email AS customer_email, o.order_date
  FROM public.orders AS o
  JOIN public.customers AS c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
  WHERE o.org_id = 'demo-company';

CREATE TEMP TABLE seed_items ON COMMIT DROP AS
  SELECT o.order_number, p.name AS product, i.quantity, i.unit_price
  FROM public.order_items AS i
  JOIN public.orders AS o ON o.org_id = i.org_id AND o.order_id = i.order_id
  JOIN public.products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
  WHERE i.org_id = 'demo-company';

CREATE TEMP TABLE seed_flat ON COMMIT DROP AS
  SELECT row_no, order_number, order_date, customer_name, customer_email, customer_city,
         product_name, category, unit_price, quantity
  FROM staging.flat_sales
  WHERE org_id = 'demo-company';

-- 2. Write them as the target company.
SELECT set_config('app.tenant_id', current_setting('seed.target_org'), true);

INSERT INTO public.customers (org_id, name, email, city)
SELECT current_setting('app.tenant_id'), name, email, city
FROM seed_customers
ON CONFLICT (org_id, email) DO NOTHING;

INSERT INTO public.categories (org_id, name)
SELECT current_setting('app.tenant_id'), name
FROM seed_categories
ON CONFLICT (org_id, name) DO NOTHING;

INSERT INTO public.products (org_id, category_id, name, list_price, description)
SELECT t.org_id, t.category_id, s.name, s.list_price, s.description
FROM seed_products AS s
JOIN public.categories AS t ON t.org_id = current_setting('app.tenant_id') AND t.name = s.category
ON CONFLICT (org_id, name) DO NOTHING;

INSERT INTO public.orders (org_id, order_number, customer_id, order_date)
SELECT t.org_id, s.order_number, t.customer_id, s.order_date
FROM seed_orders AS s
JOIN public.customers AS t ON t.org_id = current_setting('app.tenant_id') AND t.email = s.customer_email
ON CONFLICT (org_id, order_number) DO NOTHING;

INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
SELECT tord.org_id, tord.order_id, tprod.product_id, s.quantity, s.unit_price
FROM seed_items AS s
JOIN public.orders AS tord ON tord.org_id = current_setting('app.tenant_id') AND tord.order_number = s.order_number
JOIN public.products AS tprod ON tprod.org_id = tord.org_id AND tprod.name = s.product
ON CONFLICT (org_id, order_id, product_id) DO NOTHING;

INSERT INTO staging.flat_sales
  (org_id, order_number, order_date, customer_name, customer_email, customer_city,
   product_name, category, unit_price, quantity)
SELECT current_setting('app.tenant_id'), order_number, order_date, customer_name, customer_email,
       customer_city, product_name, category, unit_price, quantity
FROM seed_flat
WHERE NOT EXISTS (SELECT 1 FROM staging.flat_sales WHERE org_id = current_setting('app.tenant_id'))
ORDER BY row_no;
