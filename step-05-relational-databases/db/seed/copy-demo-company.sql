-- Copies the demo company's sales into another company, so a real signed-in
-- account has data to ask about. Run by scripts/seed-my-company.ts, which
-- sets seed.target_org for this transaction first.
--
-- Safe to run twice: every insert skips rows the company already has (by
-- their natural keys: email, category name, product name, order number).
-- New companies get new ids; rows are matched by those natural keys. The flat
-- spreadsheet (for compare_designs) is copied only if the company has none.

INSERT INTO public.customers (org_id, name, email, city)
SELECT current_setting('seed.target_org'), name, email, city
FROM public.customers
WHERE org_id = 'demo-company'
ON CONFLICT (org_id, email) DO NOTHING;

INSERT INTO public.categories (org_id, name)
SELECT current_setting('seed.target_org'), name
FROM public.categories
WHERE org_id = 'demo-company'
ON CONFLICT (org_id, name) DO NOTHING;

INSERT INTO public.products (org_id, category_id, name, list_price)
SELECT t.org_id, t.category_id, p.name, p.list_price
FROM public.products AS p
JOIN public.categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
JOIN public.categories AS t ON t.org_id = current_setting('seed.target_org') AND t.name = c.name
WHERE p.org_id = 'demo-company'
ON CONFLICT (org_id, name) DO NOTHING;

INSERT INTO public.orders (org_id, order_number, customer_id, order_date)
SELECT t.org_id, o.order_number, t.customer_id, o.order_date
FROM public.orders AS o
JOIN public.customers AS c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
JOIN public.customers AS t ON t.org_id = current_setting('seed.target_org') AND t.email = c.email
WHERE o.org_id = 'demo-company'
ON CONFLICT (org_id, order_number) DO NOTHING;

INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
SELECT tord.org_id, tord.order_id, tprod.product_id, i.quantity, i.unit_price
FROM public.order_items AS i
JOIN public.orders AS o ON o.org_id = i.org_id AND o.order_id = i.order_id
JOIN public.products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
JOIN public.orders AS tord ON tord.org_id = current_setting('seed.target_org') AND tord.order_number = o.order_number
JOIN public.products AS tprod ON tprod.org_id = tord.org_id AND tprod.name = p.name
WHERE i.org_id = 'demo-company'
ON CONFLICT (org_id, order_id, product_id) DO NOTHING;

INSERT INTO staging.flat_sales
  (org_id, order_number, order_date, customer_name, customer_email, customer_city,
   product_name, category, unit_price, quantity)
SELECT current_setting('seed.target_org'), order_number, order_date, customer_name, customer_email,
       customer_city, product_name, category, unit_price, quantity
FROM staging.flat_sales
WHERE org_id = 'demo-company'
  AND NOT EXISTS (SELECT 1 FROM staging.flat_sales WHERE org_id = current_setting('seed.target_org'))
ORDER BY row_no;
