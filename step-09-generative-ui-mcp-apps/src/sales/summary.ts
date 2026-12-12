import { LINES, ORDERS_IN_RANGE } from "./questions";

/**
 * The queries behind get_sales_summary: totals grouped by month, product or
 * customer. They use the same pieces as answer_business_question
 * (ORDERS_IN_RANGE and LINES, so the company and date filter are written
 * once) and the same columns as its monthly_revenue, top_products and
 * best_customers questions, plus a units total and a share of revenue.
 *
 * Parameters: $1 the caller's company, $2 from, $3 to (or NULL), $4 how many
 * groups to return.
 *
 * Each query also counts all groups (count(*) OVER (), worked out before
 * LIMIT), so the tool can say "showing 12 of 30" instead of silently cutting
 * the list.
 */

export const GROUP_BY = ["month", "product", "customer"] as const;
export type GroupBy = (typeof GROUP_BY)[number];

const MEASURES = `
  count(DISTINCT o.order_id)::int AS orders,
  sum(i.quantity)::int AS units,
  sum(i.quantity * i.unit_price)::float8 AS revenue,
  round(100 * sum(i.quantity * i.unit_price) / sum(sum(i.quantity * i.unit_price)) OVER (), 1)::float8 AS percent_of_revenue,
  count(*) OVER ()::int AS all_groups`;

export const SUMMARY_SQL: Record<GroupBy, string> = {
  // The latest months, shown oldest first so they read like a timeline.
  month: `
    SELECT * FROM (
      SELECT to_char(o.order_date, 'YYYY-MM') AS month, ${MEASURES}
      FROM orders o ${LINES}
      WHERE ${ORDERS_IN_RANGE}
      GROUP BY 1 ORDER BY 1 DESC LIMIT $4
    ) AS latest ORDER BY month`,

  product: `
    SELECT p.name AS product, c.name AS category, ${MEASURES}
    FROM orders o ${LINES}
    JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
    JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
    WHERE ${ORDERS_IN_RANGE}
    GROUP BY p.name, c.name ORDER BY revenue DESC, product LIMIT $4`,

  customer: `
    SELECT cu.name AS customer, cu.city, ${MEASURES}
    FROM orders o ${LINES}
    JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
    WHERE ${ORDERS_IN_RANGE}
    GROUP BY cu.name, cu.city ORDER BY revenue DESC, customer LIMIT $4`,
};

/** Totals over every order in the range, whatever the grouping. $1 to $3. */
export const SUMMARY_TOTALS_SQL = `
  SELECT count(DISTINCT o.order_id)::int AS orders,
         coalesce(sum(i.quantity), 0)::int AS units,
         coalesce(sum(i.quantity * i.unit_price), 0)::float8 AS revenue
  FROM orders o ${LINES}
  WHERE ${ORDERS_IN_RANGE}`;
