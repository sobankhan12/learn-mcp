-- 0003: Second normal form (2NF).
--
-- The rule: be in 1NF, and every non-key column depends on the WHOLE key,
-- not on part of it. (It only matters when the key has several columns.)
--
-- staging.sales_1nf is keyed by (org_id, order_number, product_name). What
-- breaks it:
-- - order_date, customer_name, customer_email, customer_city depend on
--   order_number alone: every line of order 1001 repeats them.
-- - category depends on product_name alone: every line of Basmati Rice
--   repeats 'Grocery'.
-- - quantity and unit_price depend on the whole key (this product on this
--   order), so they stay on the line.
--
-- The fix: move each group of columns to a table keyed by the part of the key
-- it depends on: orders by order_number, products by product_name, and the
-- lines keep the full key.
--
-- Cleaning decisions, written down because the spreadsheet disagreed with
-- itself (that's the update anomaly from 0001):
-- - An order with lines that disagree takes its first line's values; here
--   every order agrees with itself, so nothing is lost.
-- - 'Beverage' is a typo of 'Beverages'.
-- - A product's list price is the price of its latest sale.

CREATE TABLE staging.orders_2nf (
  org_id         public.tenant_id NOT NULL,
  order_number   text NOT NULL,
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL,
  PRIMARY KEY (org_id, order_number)
);

CREATE TABLE staging.products_2nf (
  org_id       public.tenant_id NOT NULL,
  product_name text NOT NULL,
  category     text NOT NULL,
  list_price   numeric(12, 2) NOT NULL CHECK (list_price >= 0),
  PRIMARY KEY (org_id, product_name)
);

CREATE TABLE staging.order_lines_2nf (
  org_id       public.tenant_id NOT NULL,
  order_number text NOT NULL,
  product_name text NOT NULL,
  unit_price   numeric(12, 2) NOT NULL CHECK (unit_price >= 0),
  quantity     integer NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_number, product_name),
  FOREIGN KEY (org_id, order_number) REFERENCES staging.orders_2nf (org_id, order_number),
  FOREIGN KEY (org_id, product_name) REFERENCES staging.products_2nf (org_id, product_name)
);

INSERT INTO staging.orders_2nf
SELECT DISTINCT ON (org_id, order_number)
  org_id, order_number, order_date, customer_name, customer_email, customer_city
FROM staging.sales_1nf
ORDER BY org_id, order_number, product_name;

INSERT INTO staging.products_2nf
SELECT DISTINCT ON (s.org_id, s.product_name)
  s.org_id,
  s.product_name,
  CASE s.category WHEN 'Beverage' THEN 'Beverages' ELSE s.category END,
  s.unit_price
FROM staging.sales_1nf AS s
ORDER BY s.org_id, s.product_name, s.order_date DESC, s.order_number DESC;

INSERT INTO staging.order_lines_2nf
SELECT org_id, order_number, product_name, unit_price, quantity
FROM staging.sales_1nf;
