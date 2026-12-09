-- The three anomalies of the flat spreadsheet (staging.flat_sales).
-- Run on the dev branch, never on step-06. Each change runs inside
-- BEGIN ... ROLLBACK, so the data is the same afterwards.

-- 1NF: several products, prices and quantities typed into one cell.
SELECT row_no, order_number, product_name, unit_price, quantity
FROM staging.flat_sales
WHERE product_name LIKE '%;%'
ORDER BY row_no;

-- UPDATE anomaly, already in the data: Karachi Foods moved to Hyderabad,
-- and only some of its rows were changed, so it now has two cities.
SELECT customer_city, count(*) AS rows, min(order_date) AS first, max(order_date) AS last
FROM staging.flat_sales
WHERE customer_name = 'Karachi Foods'
GROUP BY customer_city;

-- UPDATE anomaly, live: change the email on the latest order only.
BEGIN;
UPDATE staging.flat_sales
SET customer_email = 'purchasing@karachifoods.example'
WHERE order_number = (SELECT max(order_number) FROM staging.flat_sales WHERE customer_name = 'Karachi Foods');
SELECT customer_email, count(*) AS rows
FROM staging.flat_sales
WHERE customer_name = 'Karachi Foods'
GROUP BY customer_email;            -- two emails for one customer
ROLLBACK;

-- INSERT anomaly: a new product can't be recorded until someone buys it.
-- Fails: order_number (and the customer columns) can't be NULL.
INSERT INTO staging.flat_sales (product_name, category, unit_price, quantity)
VALUES ('Green Tea 100 Bags', 'Beverages', '650.00', '0');

-- DELETE anomaly: cancelling Rawal Mini Mart's only order deletes the
-- customer too (the same happens to Baby Wipes 72 if order 1150 goes).
BEGIN;
DELETE FROM staging.flat_sales WHERE order_number = '1067';
SELECT count(*) AS rows_about_rawal_mini_mart
FROM staging.flat_sales
WHERE customer_name = 'Rawal Mini Mart';   -- 0: name, email and city are gone
ROLLBACK;
