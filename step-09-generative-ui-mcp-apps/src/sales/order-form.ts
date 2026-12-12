/**
 * The queries behind get_order_form_options: the choices for the OrderForm
 * widget's customer and product pickers.
 *
 * Parameters: $1 the caller's company (from the verified token), $2 an ILIKE
 * pattern or NULL for everything, $3 how many rows to return. Row-level
 * security limits them to the company as well; naming org_id keeps the
 * query correct on its own, the same as every other read.
 *
 * Each query also counts all matches (count(*) OVER (), worked out before
 * LIMIT), so the widget can say "showing 200 of 340, search to narrow".
 */

export const CUSTOMER_OPTIONS_SQL = `
  SELECT name, email, city, count(*) OVER ()::int AS all_rows
  FROM customers
  WHERE org_id = $1
    AND ($2::text IS NULL OR name ILIKE $2 OR email ILIKE $2 OR city ILIKE $2)
  ORDER BY name, email
  LIMIT $3`;

export const PRODUCT_OPTIONS_SQL = `
  SELECT p.name, c.name AS category, p.list_price::float8 AS list_price, count(*) OVER ()::int AS all_rows
  FROM products p
  JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
  WHERE p.org_id = $1
    AND ($2::text IS NULL OR p.name ILIKE $2 OR c.name ILIKE $2)
  ORDER BY p.name
  LIMIT $3`;
