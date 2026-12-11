/**
 * The questions compare_designs asks of both designs: the old flat
 * spreadsheet (staging.flat_sales) and the normalized tables.
 *
 * Each side is a fixed SQL statement returning rows of (key, value) as text,
 * so the tool can line them up by key and list every difference. $1 is the
 * caller's company on both sides; the model only picks a comparison by name.
 */

export const COMPARISON_NAMES = ["revenue_by_city", "customer_details", "categories", "totals"] as const;

export type ComparisonName = (typeof COMPARISON_NAMES)[number];

export interface Comparison {
  /** What the comparison asks, for the model and the summary. */
  summary: string;
  /** Why the two designs disagree: the anomaly behind the differences. */
  explanation: string;
  flatSql: string;
  normalizedSql: string;
}

/**
 * The flat table's price and quantity are text, and a few cells hold two
 * values ('160.00; 380.00'). To add them up at all, the flat side must split
 * those cells first, which is itself the 1NF problem showing.
 */
const FLAT_LINES = `staging.flat_sales f
  CROSS JOIN LATERAL unnest(string_to_array(f.unit_price, '; '), string_to_array(f.quantity, '; ')) AS x(price, qty)`;

export const COMPARISONS: Record<ComparisonName, Comparison> = {
  revenue_by_city: {
    summary: "Revenue per city.",
    explanation:
      "In the flat table each row carries its own copy of the customer's city, so when a customer moves and only some rows are updated (an update anomaly), their revenue is split across the old and the new city. The normalized design stores the city once on the customer, so all of a customer's revenue counts under their one current city.",
    flatSql: `
      SELECT f.customer_city AS key, sum(x.qty::int * x.price::numeric)::numeric(14, 2)::text AS value
      FROM ${FLAT_LINES}
      WHERE f.org_id = $1
      GROUP BY 1 ORDER BY 1`,
    normalizedSql: `
      SELECT cu.city AS key, sum(i.quantity * i.unit_price)::numeric(14, 2)::text AS value
      FROM orders o
      JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
      JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
      WHERE o.org_id = $1
      GROUP BY 1 ORDER BY 1`,
  },

  customer_details: {
    summary: "Each customer's city and email.",
    explanation:
      "The flat table repeats a customer's city and email on every order line, so the copies can disagree: a move recorded on some rows only, or a typo on a few. The normalized customers table holds one city and one email per customer, so there is only one answer.",
    flatSql: `
      SELECT f.customer_name AS key,
             'city: ' || string_agg(DISTINCT f.customer_city, ' / ') || '; email: ' || string_agg(DISTINCT f.customer_email, ' / ') AS value
      FROM staging.flat_sales f
      WHERE f.org_id = $1
      GROUP BY 1 ORDER BY 1`,
    normalizedSql: `
      SELECT cu.name AS key, 'city: ' || cu.city || '; email: ' || cu.email AS value
      FROM customers cu
      WHERE cu.org_id = $1
      ORDER BY 1`,
  },

  categories: {
    summary: "Order lines per product category.",
    explanation:
      "The flat table types the category as free text on every row, so it picks up typos ('Beverage') and cells holding two values ('Grocery; Grocery'), and those lines are counted under made-up categories. In the normalized design a category is a row that products point at, so every line counts under a real category.",
    flatSql: `
      SELECT f.category AS key, count(*)::text AS value
      FROM staging.flat_sales f
      WHERE f.org_id = $1
      GROUP BY 1 ORDER BY 1`,
    normalizedSql: `
      SELECT c.name AS key, count(*)::text AS value
      FROM order_items i
      JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
      JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE i.org_id = $1
      GROUP BY 1 ORDER BY 1`,
  },

  totals: {
    summary: "Headline counts and total revenue.",
    explanation:
      "Counting the flat table gives wrong totals: rows aren't order lines when one cell holds two products, two product names typed into one cell look like an extra product, and a typo in an email looks like an extra customer. Revenue only matches because the flat query splits the multi-value cells first; a plain sum over the text columns isn't even possible.",
    flatSql: `
      SELECT 'order lines' AS key, count(*)::text AS value FROM staging.flat_sales WHERE org_id = $1
      UNION ALL SELECT 'orders', count(DISTINCT order_number)::text FROM staging.flat_sales WHERE org_id = $1
      UNION ALL SELECT 'distinct customer emails', count(DISTINCT customer_email)::text FROM staging.flat_sales WHERE org_id = $1
      UNION ALL SELECT 'distinct product names', count(DISTINCT product_name)::text FROM staging.flat_sales WHERE org_id = $1
      UNION ALL SELECT 'revenue', coalesce(sum(x.qty::int * x.price::numeric), 0)::numeric(14, 2)::text FROM ${FLAT_LINES} WHERE f.org_id = $1`,
    normalizedSql: `
      SELECT 'order lines' AS key, count(*)::text AS value FROM order_items WHERE org_id = $1
      UNION ALL SELECT 'orders', count(*)::text FROM orders WHERE org_id = $1
      UNION ALL SELECT 'distinct customer emails', count(*)::text FROM customers WHERE org_id = $1
      UNION ALL SELECT 'distinct product names', count(*)::text FROM products WHERE org_id = $1
      UNION ALL SELECT 'revenue', coalesce(sum(quantity * unit_price), 0)::numeric(14, 2)::text FROM order_items WHERE org_id = $1`,
  },
};

export interface KeyValue {
  key: string;
  value: string;
}

export interface Difference {
  key: string;
  flat: string | null;
  normalized: string | null;
}

/** Lines both sides up by key and keeps only the keys where they disagree. */
export function diff(flat: KeyValue[], normalized: KeyValue[]): Difference[] {
  const left = new Map(flat.map((r) => [r.key, r.value]));
  const right = new Map(normalized.map((r) => [r.key, r.value]));
  const keys = [...new Set([...left.keys(), ...right.keys()])].sort();
  return keys
    .map((key) => ({ key, flat: left.get(key) ?? null, normalized: right.get(key) ?? null }))
    .filter((d) => d.flat !== d.normalized);
}
