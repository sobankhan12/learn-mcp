-- 0004: Third normal form (3NF), and the tables the server uses.
--
-- The rule: be in 2NF, and no non-key column depends on another non-key
-- column. Each fact is stored once, in the table it describes.
--
-- What breaks it in staging.orders_2nf (keyed by order_number):
-- - customer_email and customer_city depend on customer_name, not on the
--   order: order_number -> customer_name -> customer_city. Karachi Foods'
--   city is still typed on each of its orders, so it can still disagree.
--
-- The fix: a customers table, and orders point at a customer by key.
--
-- staging.products_2nf (product -> category) is already in 3NF, because a
-- category here has no facts of its own. We still give categories their own
-- table: then a category is a row that products point at with a foreign key,
-- so a rename is one change, and a typo like 'Beverage' can't come back.
--
-- Every table is owned by a company (org_id), and the company is in every key:
-- - primary keys are (org_id, <id>), and
-- - foreign keys are (org_id, <id>) -> (org_id, <id>),
-- so Postgres itself refuses an order that points at another company's
-- customer, or a line that points at another company's product
-- (book lesson 19.7). The ids come from identity columns.
--
-- The copy we keep on purpose: order_items.unit_price repeats the product's
-- price, which looks like the redundancy we just removed. It isn't the same
-- fact. products.list_price is today's price; order_items.unit_price is the
-- price this sale was made at. When Cooking Oil went from 3200 to 3450 on
-- 1 June, the orders before that must keep 3200, or last year's revenue
-- would change every time the catalog does.

-- Shared rules for names and money, so every table checks them the same way.
CREATE DOMAIN public.short_name AS text
  CHECK (VALUE = trim(VALUE) AND length(VALUE) BETWEEN 1 AND 200);
CREATE DOMAIN public.money_pkr AS numeric(12, 2)
  CHECK (VALUE >= 0);

CREATE TABLE public.customers (
  org_id      public.tenant_id NOT NULL,
  customer_id bigint GENERATED ALWAYS AS IDENTITY,
  name        public.short_name NOT NULL,
  email       text NOT NULL CHECK (email = lower(email) AND email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  city        public.short_name NOT NULL,
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE public.categories (
  org_id      public.tenant_id NOT NULL,
  category_id bigint GENERATED ALWAYS AS IDENTITY,
  name        public.short_name NOT NULL,
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE public.products (
  org_id      public.tenant_id NOT NULL,
  product_id  bigint GENERATED ALWAYS AS IDENTITY,
  category_id bigint NOT NULL,
  name        public.short_name NOT NULL,
  list_price  public.money_pkr NOT NULL,
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, category_id) REFERENCES public.categories (org_id, category_id)
);

CREATE TABLE public.orders (
  org_id       public.tenant_id NOT NULL,
  order_id     bigint GENERATED ALWAYS AS IDENTITY,
  order_number text NOT NULL CHECK (order_number ~ '^[A-Za-z0-9-]{1,40}$'),
  customer_id  bigint NOT NULL,
  order_date   date NOT NULL CHECK (order_date >= DATE '2000-01-01'),
  PRIMARY KEY (org_id, order_id),
  UNIQUE (org_id, order_number),
  FOREIGN KEY (org_id, customer_id) REFERENCES public.customers (org_id, customer_id)
);

CREATE TABLE public.order_items (
  org_id     public.tenant_id NOT NULL,
  order_id   bigint NOT NULL,
  product_id bigint NOT NULL,
  quantity   integer NOT NULL CHECK (quantity BETWEEN 1 AND 100000),
  -- The price this sale was made at: a copy of the list price, on purpose.
  unit_price public.money_pkr NOT NULL,
  PRIMARY KEY (org_id, order_id, product_id),
  -- Deleting an order deletes its lines; nothing else cascades.
  FOREIGN KEY (org_id, order_id) REFERENCES public.orders (org_id, order_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id) REFERENCES public.products (org_id, product_id)
);

-- Foreign keys aren't indexed automatically; these keep joins and the
-- "orders of this customer" lookups fast.
CREATE INDEX ON public.products (org_id, category_id);
CREATE INDEX ON public.orders (org_id, customer_id);
CREATE INDEX ON public.orders (org_id, order_date);
CREATE INDEX ON public.order_items (org_id, product_id);

-- Move the demo company's data in, parents before children.

-- One customer per name. Two cleaning decisions, because the spreadsheet
-- disagreed with itself:
-- - email: the one used on most rows (Lahore Mart's 'buyings@' is a typo).
-- - city: the one on the latest order (Karachi Foods moved to Hyderabad).
INSERT INTO public.customers (org_id, name, email, city)
SELECT
  o.org_id,
  o.customer_name,
  (SELECT e.customer_email
     FROM staging.orders_2nf AS e
    WHERE e.org_id = o.org_id AND e.customer_name = o.customer_name
    GROUP BY e.customer_email
    ORDER BY count(*) DESC, e.customer_email
    LIMIT 1),
  o.customer_city
FROM (
  SELECT DISTINCT ON (org_id, customer_name) org_id, customer_name, customer_city
  FROM staging.orders_2nf
  ORDER BY org_id, customer_name, order_date DESC, order_number DESC
) AS o;

INSERT INTO public.categories (org_id, name)
SELECT DISTINCT org_id, category FROM staging.products_2nf;

INSERT INTO public.products (org_id, category_id, name, list_price)
SELECT p.org_id, c.category_id, p.product_name, p.list_price
FROM staging.products_2nf AS p
JOIN public.categories AS c ON c.org_id = p.org_id AND c.name = p.category;

INSERT INTO public.orders (org_id, order_number, customer_id, order_date)
SELECT o.org_id, o.order_number, c.customer_id, o.order_date
FROM staging.orders_2nf AS o
JOIN public.customers AS c ON c.org_id = o.org_id AND c.name = o.customer_name;

INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
SELECT l.org_id, o.order_id, p.product_id, l.quantity, l.unit_price
FROM staging.order_lines_2nf AS l
JOIN public.orders AS o ON o.org_id = l.org_id AND o.order_number = l.order_number
JOIN public.products AS p ON p.org_id = l.org_id AND p.name = l.product_name;
