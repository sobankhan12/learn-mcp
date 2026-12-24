import { describe, expect, it } from "vitest";
import * as comparisons from "../src/sales/comparisons";
import * as createOrder from "../src/sales/create-order";
import { TEST_EMBEDDER, testEmbed, toSqlVector } from "../src/embeddings/vectors";
import * as outbox from "../src/events/outbox";
import * as policyDocuments from "../src/policy/documents";
import * as policySearch from "../src/policy/search";
import * as imports from "../src/sales/imports";
import * as orders from "../src/sales/orders";
import * as playbook from "../src/settings/playbook";
import * as questions from "../src/sales/questions";
import * as reports from "../src/sales/reports";
import * as summary from "../src/sales/summary";
import { withOwnerDb } from "./helpers/owner-db";

// Checks of the code itself, for the bugs row-level security hides.
//
// 1. Every tool query filters on its own company ($1).
//    If a query forgets `org_id = $1`, the data matrix can't tell: the policy
//    still hides other companies' rows, so the tool looks right. But the
//    query is wrong, and the policy is now the only guard. To see what the
//    query itself would return, this runs every tool query as the owner role,
//    which on Neon has BYPASSRLS (so no policy filters anything), for a
//    company that has no data at all. A query that filters correctly returns
//    nothing (or only zeros). A query that forgot its filter returns other
//    companies' rows.
//
// 2. No tool reaches the database except through forTenant.

/** A question vector for the search queries (step 8). */
const QUESTION = toSqlVector(testEmbed(["Can I give a new customer 12% off?"])[0] ?? []);

/** A company with no rows anywhere. */
const EMPTY = "query-check-empty-company";

/** Every tool query with parameters for EMPTY. A new query must be added here (see the coverage test). */
function toolQueries(): { name: string; sql: string; params: unknown[] }[] {
  const range = [EMPTY, null, null];
  return [
    ...questions.QUESTION_NAMES.map((q) => {
      const { sql, limited } = questions.QUESTIONS[q];
      return { name: `question ${q}`, sql, params: limited ? [...range, 50] : range };
    }),
    ...comparisons.COMPARISON_NAMES.flatMap((c) => [
      { name: `comparison ${c} (flat)`, sql: comparisons.COMPARISONS[c].flatSql, params: [EMPTY] },
      { name: `comparison ${c} (normalized)`, sql: comparisons.COMPARISONS[c].normalizedSql, params: [EMPTY] },
    ]),
    { name: "list_orders", sql: orders.LIST_ORDERS_SQL, params: [...range, null, null, null, null, null, 51] },
    { name: "list_orders count", sql: orders.COUNT_ORDERS_SQL, params: [...range, null, null, null] },
    ...summary.GROUP_BY.map((g) => ({ name: `summary by ${g}`, sql: summary.SUMMARY_SQL[g], params: [...range, 24] })),
    { name: "summary totals", sql: summary.SUMMARY_TOTALS_SQL, params: range },
    { name: "create_order customer", sql: createOrder.FIND_CUSTOMER_SQL, params: [EMPTY, "Lahore Mart"] },
    { name: "create_order products", sql: createOrder.FIND_PRODUCTS_SQL, params: [EMPTY, ["sugar 1kg", "cooking oil 5l"]] },
    // Step 11: submit_draft reads a saved order back to check a retry.
    { name: "submit_draft saved order", sql: createOrder.FIND_ORDER_SQL, params: [EMPTY, "WEB-1001"] },
    // Step 8: search by meaning, with a real question vector from the test embedder.
    { name: "search_sales_policy", sql: policySearch.POLICY_SEARCH_SQL, params: [EMPTY, QUESTION, TEST_EMBEDDER, 3] },
    { name: "search_sales_policy count", sql: policySearch.POLICY_COUNT_SQL, params: [EMPTY, TEST_EMBEDDER] },
    { name: "find_products", sql: policySearch.PRODUCT_SEARCH_SQL, params: [EMPTY, QUESTION, TEST_EMBEDDER, 3] },
    { name: "find_products count", sql: policySearch.PRODUCT_COUNT_SQL, params: [EMPTY, TEST_EMBEDDER] },
    { name: "add_policy_document current version", sql: policyDocuments.CURRENT_DOCUMENT_SQL, params: [EMPTY, "discounts"] },
    // Step 10: the settings behind the company-playbook skill.
    { name: "company playbook", sql: playbook.PLAYBOOK_SQL, params: [EMPTY] },
    { name: "company playbook (read)", sql: playbook.PLAYBOOK_READ_SQL, params: [EMPTY] },
    // Step 12: the import consumer finds the import a message belongs to.
    { name: "import consumer: the import", sql: imports.FIND_IMPORT_SQL, params: [EMPTY, "00000000-0000-4000-8000-000000000000", "query-check-user"] },
    // get_import_status: even with the policy bypassed, the queries see only the company's rows.
    { name: "import status", sql: imports.IMPORT_STATUS_SQL, params: [EMPTY, "query-check-user", null] },
    { name: "import failures", sql: imports.IMPORT_FAILURES_SQL, params: [EMPTY, "00000000-0000-4000-8000-000000000000", 10] },
    { name: "import failure reasons", sql: imports.IMPORT_FAILURE_REASONS_SQL, params: [EMPTY, "00000000-0000-4000-8000-000000000000", 5] },
    // Step 15: the outbox. INSERT_EVENT_SQL needs the company's counter row,
    // which EMPTY doesn't have, so it writes nothing here.
    { name: "events: insert", sql: outbox.INSERT_EVENT_SQL, params: [EMPTY, "order.created", "{}", "query-check", "query-check-user", "00000000-0000-4000-8000-000000000000"] },
    { name: "events: months at target", sql: outbox.MONTHS_AT_TARGET_SQL, params: [EMPTY, ["2026-11-01", "2026-12-01"]] },
    { name: "events: newest number", sql: outbox.HEAD_SQL, params: [EMPTY] },
    { name: "events: after a cursor", sql: outbox.EVENTS_AFTER_SQL, params: [EMPTY, "order.created", 0, 999_999, new Date(0), 50] },
    { name: "events: newest", sql: outbox.NEWEST_SQL, params: [EMPTY, null, 999_999, new Date(0), 50] },
    { name: "events: every kind after a cursor", sql: outbox.EVENTS_AFTER_SQL, params: [EMPTY, null, 0, 999_999, new Date(0), 50] },
    { name: "events: skipped", sql: outbox.SKIPPED_SQL, params: [EMPTY, "order.created", 0, new Date("2100-01-01")] },
    { name: "events: one", sql: outbox.EVENT_SQL, params: [EMPTY, 1] },
    { name: "events: unpublished", sql: outbox.UNPUBLISHED_SQL, params: [EMPTY, 50] },
    // Step 13: the sales report Workflow. The page query also INSERTs its
    // parts; for a company with no orders it reads nothing and writes nothing.
    { name: "report: find", sql: reports.FIND_REPORT_SQL, params: [EMPTY, "00000000-0000-4000-8000-000000000000"] },
    { name: "report: plan pages", sql: reports.PLAN_PAGES_SQL, params: [EMPTY, 2026, null] },
    // Step 14: a report over several years (2024 to 2026).
    { name: "report: plan pages (3 years)", sql: reports.PLAN_PAGES_SQL, params: [EMPTY, 2024, 2026] },
    { name: "report: read page", sql: reports.READ_PAGE_SQL, params: [EMPTY, "00000000-0000-4000-8000-000000000000", 2026, 1, "0", "9223372036854775807", 200, null] },
    { name: "report: read page (3 years)", sql: reports.READ_PAGE_SQL, params: [EMPTY, "00000000-0000-4000-8000-000000000000", 2024, 1, "0", "9223372036854775807", 200, 2026] },
    { name: "report: totals", sql: reports.COMPUTE_TOTALS_SQL, params: [EMPTY, "00000000-0000-4000-8000-000000000000", 10] },
    { name: "publish: the report now", sql: reports.REPORT_STATE_SQL, params: [EMPTY, "00000000-0000-4000-8000-000000000000"] },
    { name: "start_sales_report: running report", sql: reports.FIND_RUNNING_REPORT_SQL, params: [EMPTY, 2026] },
    { name: "get_report_status (latest)", sql: reports.REPORT_STATUS_SQL, params: [EMPTY, "query-check-user", null] },
    { name: "get_report_status (by id)", sql: reports.REPORT_STATUS_SQL, params: [EMPTY, "query-check-user", "00000000-0000-4000-8000-000000000000"] },
  ];
}

/** Every complete SQL statement the sales modules export (fragments have no SELECT). */
function exportedStatements(): Set<string> {
  const found = new Set<string>();
  const collect = (value: unknown): void => {
    if (typeof value === "string") {
      if (/^\s*(WITH|SELECT)\b/i.test(value)) found.add(value);
    } else if (value && typeof value === "object") {
      for (const v of Object.values(value)) collect(v);
    }
  };
  for (const module of [comparisons, createOrder, orders, questions, summary, policySearch, policyDocuments, playbook, imports, reports, outbox]) collect(module);
  return found;
}

/** Zero, null or empty: what a correct query returns for a company with no data. */
const isEmptyValue = (v: unknown) =>
  v === null || v === 0 || v === "0" || v === "0.00" || v === "" || (Array.isArray(v) && v.length === 0);

describe("every tool query filters on the caller's company", () => {
  it("covers every query the sales modules export", () => {
    const checked = new Set(toolQueries().map((q) => q.sql));
    const missing = [...exportedStatements()].filter((sql) => !checked.has(sql));
    expect(missing, "add these queries to toolQueries() in this test").toEqual([]);
  });

  it("returns nothing of other companies' when no policy filters it", async () => {
    const leaks = await withOwnerDb(async (db) => {
      // This check only means something for a role that bypasses the policies.
      const bypass = (await db.query<{ b: boolean }>("SELECT rolbypassrls AS b FROM pg_roles WHERE rolname = current_user")).rows[0]?.b;
      expect(bypass, "the owner role should have BYPASSRLS on Neon").toBe(true);

      const found: string[] = [];
      for (const { name, sql, params } of toolQueries()) {
        const { rows } = await db.query<Record<string, unknown>>(sql, params);
        // compare_designs labels its rows with a fixed key ('orders', 'revenue', ...).
        const leaked = rows.filter((row) => Object.entries(row).some(([column, v]) => column !== "key" && !isEmptyValue(v)));
        if (leaked.length > 0) found.push(`${name}: ${leaked.length} row(s) of other companies`);
      }
      return found;
    });
    expect(leaks).toEqual([]);
  });
});

describe("create_order's line insert prices only the caller's own products", () => {
  it("copies no other company's product into an order, even with the policy bypassed", async () => {
    const inserted = await withOwnerDb(async (db) => {
      // Real products and a real order of some other company, as the owner (BYPASSRLS).
      const products = (await db.query<{ id: string }>("SELECT product_id::text AS id FROM products LIMIT 3")).rows.map((r) => r.id);
      const order = (await db.query<{ id: string }>("SELECT order_id::text AS id FROM orders LIMIT 1")).rows[0]?.id;
      expect(products.length, "the dev branch should have products").toBeGreaterThan(0);
      await db.query("BEGIN");
      try {
        const { rowCount } = await db.query(createOrder.INSERT_LINES_SQL, [EMPTY, order, products, products.map(() => 1)]);
        return rowCount;
      } finally {
        await db.query("ROLLBACK");
      }
    });
    expect(inserted).toBe(0);
  });
});

describe("every tool reaches the database through forTenant", () => {
  // The source of every tool, read at build time.
  const sources = import.meta.glob("../src/tools/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

  it("no tool imports the raw connection (src/db/client)", () => {
    expect(Object.keys(sources).length).toBeGreaterThan(5);
    const offenders = Object.entries(sources)
      .filter(([, source]) => /from\s+["']\.\.\/db\/client["']/.test(source))
      .map(([file]) => file);
    expect(offenders, "use forTenant from src/db/tenant instead").toEqual([]);
  });
});
