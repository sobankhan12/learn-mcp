/**
 * The statements behind create_order. All of them run in one forTenant
 * transaction, so an order is saved with all its lines or not at all.
 *
 * Every statement names the caller's company ($1, from the verified token)
 * as well as relying on row-level security, the same as the read tools.
 */

/** $1 company, $2 the customer's name or email (matched ignoring case). */
export const FIND_CUSTOMER_SQL = `
  SELECT customer_id::text AS customer_id, name
  FROM customers
  WHERE org_id = $1 AND (lower(name) = lower($2) OR email = lower($2))
  LIMIT 2`;

/**
 * $1 company, $2 product names in lower case. FOR SHARE locks these product
 * rows until the transaction ends, so nobody can change a price between the
 * moment we read it and the moment the order line copies it.
 */
export const FIND_PRODUCTS_SQL = `
  SELECT product_id::text AS product_id, name, list_price::text AS list_price
  FROM products
  WHERE org_id = $1 AND lower(name) = ANY($2::text[])
  FOR SHARE`;

/**
 * $1 company, $2 order number, $3 customer_id, $4 order date. A number the
 * company already used inserts nothing and returns no row, instead of an
 * error that would end the transaction.
 */
export const INSERT_ORDER_SQL = `
  INSERT INTO orders (org_id, order_number, customer_id, order_date)
  VALUES ($1, $2, $3::bigint, $4::date)
  ON CONFLICT (org_id, order_number) DO NOTHING
  RETURNING order_id::text AS order_id`;

/**
 * $1 company, $2 order_id, $3 product ids, $4 quantities (same order).
 * unit_price is copied from the product's list price here, in the database,
 * as designed in step 5: the line keeps the price of this sale even when the
 * list price changes later. The model never sends a price.
 */
export const INSERT_LINES_SQL = `
  INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
  SELECT $1, $2::bigint, p.product_id, line.quantity, p.list_price
  FROM unnest($3::bigint[], $4::int[]) AS line(product_id, quantity)
  JOIN products p ON p.org_id = $1 AND p.product_id = line.product_id
  RETURNING product_id::text AS product_id, quantity, unit_price::text AS unit_price`;

/**
 * Step 11: one saved order's lines, with its date and customer, for
 * submit_draft's retry check. $1 company, $2 order number. No row back means
 * the company has no order with that number.
 */
export const FIND_ORDER_SQL = `
  SELECT to_char(o.order_date, 'YYYY-MM-DD') AS order_date, c.name AS customer,
         p.name AS product, i.quantity, i.unit_price::text AS unit_price
  FROM orders o
  JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
  JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
  JOIN products p ON p.org_id = o.org_id AND p.product_id = i.product_id
  WHERE o.org_id = $1 AND o.order_number = $2
  ORDER BY p.name`;
