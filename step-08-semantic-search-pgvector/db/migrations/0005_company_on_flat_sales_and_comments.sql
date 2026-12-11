-- 0005: the flat spreadsheet gets an owner, and every table a description.
--
-- compare_designs reads staging.flat_sales next to the normalized tables. A
-- tool must only ever read the caller's own company, so the spreadsheet needs
-- an org_id like every other table. All of its rows are the demo company's.
-- (0001 is already applied on some branches, so the change goes in a new
-- file: a migration that has run is never edited.)

ALTER TABLE staging.flat_sales ADD COLUMN org_id public.tenant_id NOT NULL DEFAULT 'demo-company';
-- The default only filled the existing rows; new rows must say whose they are.
ALTER TABLE staging.flat_sales ALTER COLUMN org_id DROP DEFAULT;
CREATE INDEX ON staging.flat_sales (org_id);

-- describe_schema reads these, so the model can explain each table.
COMMENT ON TABLE public.customers IS
  'A shop that buys from the company. Name, email and city are stored once here, and orders point at the customer.';
COMMENT ON TABLE public.categories IS
  'A product category (Grocery, Beverages, ...). Products point at one.';
COMMENT ON TABLE public.products IS
  'A product the company sells, with its category and today''s list price.';
COMMENT ON TABLE public.orders IS
  'One order from one customer on one day. order_number is the number people use; order_id is the internal key.';
COMMENT ON TABLE public.order_items IS
  'One product on one order: quantity, and unit_price, the price the sale was made at (kept on purpose, so old sales keep their price when the list price changes).';
COMMENT ON TABLE staging.flat_sales IS
  'The old sales spreadsheet, loaded unchanged: one row per order line, repeating customer and product details. Kept only to compare with the normalized design.';
