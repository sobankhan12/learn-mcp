/**
 * The ten business questions answer_business_question can answer.
 *
 * Each one is a fixed SQL statement written and reviewed here. The model
 * only picks a question by name and fills in typed parameters; it never
 * sends SQL, so it can't read another company's rows, change data, or run a
 * slow query nobody tested.
 *
 * Parameters, always in this order:
 *   $1 the caller's company (from the verified token, never from the model)
 *   $2 from date or NULL, $3 to date or NULL (inclusive, on order_date)
 *   $4 the row limit, only for questions with `limited: true`
 *
 * Every join repeats org_id (o.org_id = i.org_id ...), the same way the
 * foreign keys include it, so a row can only ever meet rows of its own company.
 */

export const QUESTION_NAMES = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "revenue_by_city",
  "average_order_value",
  "largest_orders",
  "inactive_customers",
  "slow_moving_products",
  "price_changes",
] as const;

export type QuestionName = (typeof QUESTION_NAMES)[number];

export interface Question {
  /** One line for the model and the text summary. */
  summary: string;
  /** Whether $4 (limit) is used: lists that can grow long are capped. */
  limited: boolean;
  sql: string;
}

/** Orders of the caller's company inside the date range (alias o). Shared with list_orders and get_sales_summary. */
export const ORDERS_IN_RANGE = `o.org_id = $1
  AND ($2::date IS NULL OR o.order_date >= $2::date)
  AND ($3::date IS NULL OR o.order_date <= $3::date)`;

/** An order's lines (alias i), joined on the company as well as the order. */
export const LINES = `JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id`;

export const QUESTIONS: Record<QuestionName, Question> = {
  monthly_revenue: {
    summary: "Revenue and number of orders for each month.",
    limited: false,
    sql: `
      SELECT to_char(o.order_date, 'YYYY-MM') AS month,
             count(DISTINCT o.order_id)::int AS orders,
             sum(i.quantity * i.unit_price)::float8 AS revenue
      FROM orders o ${LINES}
      WHERE ${ORDERS_IN_RANGE}
      GROUP BY 1 ORDER BY 1`,
  },

  top_products: {
    summary: "Products that brought in the most revenue, with units sold.",
    limited: true,
    sql: `
      SELECT p.name AS product, c.name AS category,
             sum(i.quantity)::int AS units,
             sum(i.quantity * i.unit_price)::float8 AS revenue
      FROM orders o ${LINES}
      JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
      JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE ${ORDERS_IN_RANGE}
      GROUP BY p.name, c.name ORDER BY revenue DESC, product LIMIT $4`,
  },

  best_customers: {
    summary: "Customers who spent the most, with their order count and last order date.",
    limited: true,
    sql: `
      SELECT cu.name AS customer, cu.city,
             count(DISTINCT o.order_id)::int AS orders,
             sum(i.quantity * i.unit_price)::float8 AS revenue,
             max(o.order_date)::text AS last_order
      FROM orders o ${LINES}
      JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
      WHERE ${ORDERS_IN_RANGE}
      GROUP BY cu.name, cu.city ORDER BY revenue DESC, customer LIMIT $4`,
  },

  revenue_by_category: {
    summary: "Revenue and units for each product category, with its share of the total.",
    limited: false,
    sql: `
      SELECT c.name AS category,
             sum(i.quantity)::int AS units,
             sum(i.quantity * i.unit_price)::float8 AS revenue,
             round(100 * sum(i.quantity * i.unit_price) / sum(sum(i.quantity * i.unit_price)) OVER (), 1)::float8 AS percent_of_revenue
      FROM orders o ${LINES}
      JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
      JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE ${ORDERS_IN_RANGE}
      GROUP BY c.name ORDER BY revenue DESC`,
  },

  revenue_by_city: {
    summary: "Revenue and number of customers for each city (the customer's current city).",
    limited: false,
    sql: `
      SELECT cu.city,
             count(DISTINCT cu.customer_id)::int AS customers,
             sum(i.quantity * i.unit_price)::float8 AS revenue
      FROM orders o ${LINES}
      JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
      WHERE ${ORDERS_IN_RANGE}
      GROUP BY cu.city ORDER BY revenue DESC`,
  },

  average_order_value: {
    summary: "Average value of an order for each month.",
    limited: false,
    sql: `
      SELECT to_char(t.order_date, 'YYYY-MM') AS month,
             count(*)::int AS orders,
             round(avg(t.total), 2)::float8 AS average_order_value
      FROM (
        SELECT o.order_id, o.order_date, sum(i.quantity * i.unit_price) AS total
        FROM orders o ${LINES}
        WHERE ${ORDERS_IN_RANGE}
        GROUP BY o.order_id, o.order_date
      ) AS t
      GROUP BY 1 ORDER BY 1`,
  },

  largest_orders: {
    summary: "The biggest orders by value, with customer, date and number of products.",
    limited: true,
    sql: `
      SELECT o.order_number, o.order_date::text AS order_date, cu.name AS customer,
             count(*)::int AS products,
             sum(i.quantity * i.unit_price)::float8 AS total
      FROM orders o ${LINES}
      JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
      WHERE ${ORDERS_IN_RANGE}
      GROUP BY o.order_id, o.order_number, o.order_date, cu.name
      ORDER BY total DESC, o.order_number LIMIT $4`,
  },

  inactive_customers: {
    summary:
      "Customers who have gone longest without ordering, as of the 'to' date (or the company's latest order). Customers with no order in the range come first.",
    limited: true,
    sql: `
      WITH as_of AS (
        SELECT coalesce($3::date, (SELECT max(order_date) FROM orders WHERE org_id = $1)) AS day
      )
      SELECT cu.name AS customer, cu.city, cu.email,
             max(o.order_date)::text AS last_order,
             (SELECT day FROM as_of) - max(o.order_date) AS days_since_last_order
      FROM customers cu
      LEFT JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
        AND ($2::date IS NULL OR o.order_date >= $2::date)
        AND o.order_date <= (SELECT day FROM as_of)
      WHERE cu.org_id = $1
      GROUP BY cu.customer_id, cu.name, cu.city, cu.email
      ORDER BY max(o.order_date) ASC NULLS FIRST, customer LIMIT $4`,
  },

  slow_moving_products: {
    summary: "Products with the fewest units sold, including products that didn't sell at all.",
    limited: true,
    sql: `
      SELECT p.name AS product, c.name AS category,
             coalesce(sum(s.quantity), 0)::int AS units,
             coalesce(sum(s.quantity * s.unit_price), 0)::float8 AS revenue,
             max(s.order_date)::text AS last_sold
      FROM products p
      JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      LEFT JOIN (
        SELECT i.org_id, i.product_id, i.quantity, i.unit_price, o.order_date
        FROM orders o ${LINES}
        WHERE ${ORDERS_IN_RANGE}
      ) AS s ON s.org_id = p.org_id AND s.product_id = p.product_id
      WHERE p.org_id = $1
      GROUP BY p.name, c.name ORDER BY units ASC, product LIMIT $4`,
  },

  price_changes: {
    summary: "Products sold at more than one price, with today's list price and the prices actually charged.",
    limited: false,
    sql: `
      SELECT p.name AS product,
             p.list_price::float8 AS list_price,
             min(i.unit_price)::float8 AS lowest_sold_price,
             max(i.unit_price)::float8 AS highest_sold_price,
             string_agg(DISTINCT i.unit_price::text, ', ') AS prices_charged,
             min(o.order_date) FILTER (WHERE i.unit_price = p.list_price)::text AS list_price_since
      FROM orders o ${LINES}
      JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
      WHERE ${ORDERS_IN_RANGE}
      GROUP BY p.product_id, p.name, p.list_price
      HAVING count(DISTINCT i.unit_price) > 1
      ORDER BY product`,
  },
};
