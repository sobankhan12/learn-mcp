-- 0002: First normal form (1NF).
--
-- The rule: every cell holds one value, every column holds one kind of value,
-- and every row can be told apart by a key.
--
-- What breaks it in staging.flat_sales:
-- - product_name, category, unit_price and quantity: 4 rows hold two values
--   in one cell ('Sugar 1kg; Red Lentils 1kg', '160.00; 380.00', '15; 6').
-- - unit_price and quantity are text, so '15; 6' can be stored and nothing
--   can add them up.
-- - The only key is row_no, the spreadsheet's row number, which says nothing
--   about the sale. One order line is really "this product on this order".
--
-- The fix: split every multi-value cell into its own row (the four columns
-- split together, value 1 with value 1), store numbers and money as numbers,
-- and key each line by (org_id, order_number, product_name).
--
-- The rows belong to Stockroom's demo company. org_id is the company from
-- step 4's sign-in (Better Auth organization IDs). It is in every key from
-- here on, so two companies can both have an order 1001.

-- One definition of a company ID, used by every table: the same characters
-- step 4's caller check allows, and never empty.
CREATE DOMAIN public.tenant_id AS text
  CHECK (VALUE ~ '^[A-Za-z0-9_-]{1,128}$');

CREATE TABLE staging.sales_1nf (
  org_id         public.tenant_id NOT NULL,
  order_number   text NOT NULL,
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL,
  product_name   text NOT NULL,
  category       text NOT NULL,
  unit_price     numeric(12, 2) NOT NULL CHECK (unit_price >= 0),
  quantity       integer NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_number, product_name)
);

INSERT INTO staging.sales_1nf
  (org_id, order_number, order_date, customer_name, customer_email, customer_city,
   product_name, category, unit_price, quantity)
SELECT
  'demo-company',
  f.order_number,
  f.order_date,
  trim(f.customer_name),
  lower(trim(f.customer_email)),
  trim(f.customer_city),
  trim(cell.product_name),
  trim(cell.category),
  trim(cell.unit_price)::numeric(12, 2),
  -- Order 1133 lists Red Lentils twice (once in a shared cell), so two rows
  -- now have the same key. One product on one order is one line: add them up.
  sum(trim(cell.quantity)::integer)
FROM staging.flat_sales AS f
-- unnest() with several arrays walks them side by side: the first product
-- with the first category, price and quantity, and so on.
CROSS JOIN LATERAL unnest(
  string_to_array(f.product_name, '; '),
  string_to_array(f.category, '; '),
  string_to_array(f.unit_price, '; '),
  string_to_array(f.quantity, '; ')
) AS cell(product_name, category, unit_price, quantity)
GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9;
