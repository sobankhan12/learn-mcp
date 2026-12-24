import type { Client } from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import copyDemoCompany from "../db/seed/copy-demo-company.sql?raw";
import { withDb } from "../src/db/client";
import { TEST_EMBEDDER, testEmbed, toSqlVector } from "../src/embeddings/vectors";
import { COMPARISON_NAMES } from "../src/sales/comparisons";
import { QUESTION_NAMES } from "../src/sales/questions";
import { GROUP_BY } from "../src/sales/summary";
import { rpc } from "./helpers/mcp";
import { type Connection, signUpAndConnect } from "./helpers/oauth";
import { setTenant, withOwnerDb } from "./helpers/owner-db";

// The data matrix (book lesson 19.12): act as company B against every
// business table and every tool, and find nothing of company A's.
//
// Both companies get a copy of the demo sales, so every tool has real data
// to return. A also gets marked rows that only it has ("Secret ..."), so a
// leak shows up as one of those values in B's results. And as A, the same
// tools must find those rows: a tool that sees nothing at all (for example
// one whose query runs outside forTenant, with no company set) fails here
// too, instead of passing quietly because nothing leaked.

/**
 * A's marked values. Not the bare word "secret": list_orders repeats its
 * search term ("No orders for customer contains secret"), and that's B's own
 * input, not A's data.
 */
const MARKER = /Secret (Customer|Product|Category|Policy|rule) A|SECRET-A-1|Secretville|secret-a@example\.com|987654\.32|765432\.1/i;

/**
 * A's secret rule and product description (step 8), embedded with the test
 * embedder the Worker uses in tests, so a search by B with the very same
 * words would find them if isolation failed.
 */
const SECRET_RULE = "Secret rule A: a sales rep may give a secret discount of 77% off to the warehouse cats.";
const SECRET_DESCRIPTION = "Secret Product A is a velvet hat for the warehouse cats.";
const [RULE_VECTOR, DESCRIPTION_VECTOR] = testEmbed([SECRET_RULE, SECRET_DESCRIPTION]).map(toSqlVector);
/** A 1,024-number vector in pgvector's text form, for rows that need one. */
const MATRIX_VECTOR = RULE_VECTOR ?? "";

let alice: Connection; // company A
let bob: Connection; // company B

/** A's rows the insert attempts point at (ids are A's, not B's). */
let aIds: { category: string; customer: string; product: string; otherProduct: string; order: string; importId: string; reportId: string };

async function seed(orgId: string): Promise<void> {
  await withOwnerDb(async (db) => {
    await db.query("BEGIN");
    await db.query("SELECT set_config('seed.target_org', $1, true)", [orgId]);
    await db.query(copyDemoCompany);
    await db.query("COMMIT");
  });
}

beforeAll(async () => {
  alice = await signUpAndConnect();
  bob = await signUpAndConnect();
  await seed(alice.orgId);
  await seed(bob.orgId);

  aIds = await withOwnerDb(
    async (db) => {
      const one = async (sql: string, params: unknown[] = []) => Object.values((await db.query(sql, params)).rows[0] ?? {})[0] as string;
      const A = alice.orgId;
      const category = await one("INSERT INTO categories (org_id, name) VALUES ($1, 'Secret Category A') RETURNING category_id", [A]);
      const customer = await one(
        "INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Secret Customer A', 'secret-a@example.com', 'Secretville') RETURNING customer_id",
        [A],
      );
      const product = await one(
        "INSERT INTO products (org_id, category_id, name, list_price) VALUES ($1, $2, 'Secret Product A', 999) RETURNING product_id",
        [A, category],
      );
      const order = await one(
        "INSERT INTO orders (org_id, order_number, customer_id, order_date) VALUES ($1, 'SECRET-A-1', $2, '2026-11-30') RETURNING order_id",
        [A, customer],
      );
      await db.query("INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, $3, 7, 999)", [A, order, product]);
      await db.query(
        `INSERT INTO staging.flat_sales (org_id, order_number, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity)
         VALUES ($1, 'SECRET-A-1', '2026-11-30', 'Secret Customer A', 'secret-a@example.com', 'Secretville', 'Secret Product A', 'Secret Category A', '999.00', '7')`,
        [A],
      );
      // A's settings (step 7), with a threshold no other company has.
      await db.query(
        "INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by) VALUES ($1, 'PKR', 7, 987654.32, 'matrix')",
        [A],
      );
      // A's playbook (step 10), with a target no other company has.
      await db.query("INSERT INTO company_playbooks (org_id, monthly_sales_target, updated_by) VALUES ($1, 765432.1, 'matrix')", [A]);
      // A's policy document and one passage (step 8), with a made-up vector:
      // the matrix checks who can see rows, not how well they match.
      await db.query(
        "INSERT INTO policy_documents (org_id, document_id, title, content_sha256, updated_by) VALUES ($1, 'secret-policy', 'Secret Policy A', repeat('a', 64), 'matrix')",
        [A],
      );
      await db.query(
        "INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model) VALUES ($1, 'secret-policy', 4, $2, $3::vector, $4)",
        [A, SECRET_RULE, RULE_VECTOR, TEST_EMBEDDER],
      );
      await db.query("UPDATE products SET description = $2, description_embedding = $3::vector, description_model = $4 WHERE product_id = $1", [
        product,
        SECRET_DESCRIPTION,
        DESCRIPTION_VECTOR,
        TEST_EMBEDDER,
      ]);
      const otherProduct = await one("SELECT product_id FROM products WHERE org_id = $1 AND name <> 'Secret Product A' LIMIT 1", [A]);
      // A's bulk import (step 12) and one of its items, naming A's secret order.
      const importId = crypto.randomUUID();
      await db.query("INSERT INTO imports (org_id, import_id, started_by, total_items, total_lines, batches) VALUES ($1, $2, 'matrix', 1, 1, 1)", [A, importId]);
      await db.query(
        "INSERT INTO import_items (org_id, import_id, item, order_number, csv_lines, outcome, reason) VALUES ($1, $2, 1, 'SECRET-A-1', '2', 'failed', 'Secret rule A')",
        [A, importId],
      );
      // A's year-end sales report (step 13) and one of its page parts.
      const reportId = crypto.randomUUID();
      await db.query("INSERT INTO sales_reports (org_id, report_id, started_by, year, reason) VALUES ($1, $2, 'matrix', 2026, 'Secret rule A')", [A, reportId]);
      await db.query(
        "INSERT INTO sales_report_parts (org_id, report_id, page_no, dimension, item_key, sales, orders, units) VALUES ($1, $2, 1, 'month', '2026-01', 1, 1, 1)",
        [A, reportId],
      );
      // A's outbox (step 15): one event naming A's secret order and customer.
      await db.query("INSERT INTO event_counters (org_id, last_seq) VALUES ($1, 1)", [A]);
      await db.query(
        `INSERT INTO events (org_id, seq, name, data, dedupe_key, actor_id, request_id)
         VALUES ($1, 1, 'order.created', $2::jsonb, 'matrix', 'matrix', gen_random_uuid())`,
        [A, JSON.stringify({ order_id: order, order_number: "SECRET-A-1", customer: "Secret Customer A", total: 6993 })],
      );
      return { category, customer, product, otherProduct, order, importId, reportId };
    },
    { tenant: alice.orgId },
  );
});

/**
 * Runs `work` as the Worker's role (stockroom_app) acting for `orgId`, in a
 * transaction that is always rolled back, so an attempt that wrongly
 * succeeds leaves nothing behind.
 */
function asCompany<T>(orgId: string, work: (db: Client) => Promise<T>): Promise<T> {
  return withDb(async (db) => {
    await db.query("BEGIN");
    try {
      await setTenant(db, orgId);
      return await work(db);
    } finally {
      await db.query("ROLLBACK");
    }
  });
}

/**
 * The row count of a statement, or "denied" when the role may not run it at
 * all. Runs inside a savepoint, so a refusal doesn't end the transaction and
 * many attempts can share one connection.
 */
async function attempt(db: Client, sql: string, params: unknown[] = []): Promise<number | "denied"> {
  await db.query("SAVEPOINT attempt");
  try {
    const result = await db.query(sql, params);
    return result.command === "SELECT" ? Number(result.rows[0]?.n ?? result.rowCount) : (result.rowCount ?? 0);
  } catch (error) {
    if ((error as { code?: string }).code === "42501") return "denied";
    throw error;
  } finally {
    await db.query("ROLLBACK TO SAVEPOINT attempt");
  }
}

// Each call crosses the internet to Neon, so the matrix gets more time.
describe("data matrix: every business table, as company B", { timeout: 120_000 }, () => {
  let tables: string[];
  beforeAll(async () => {
    tables = await withOwnerDb(async (db) =>
      (
        await db.query<{ name: string }>(
          `SELECT format('%I.%I', c.table_schema, c.table_name) AS name
           FROM information_schema.columns c
           JOIN information_schema.tables t USING (table_schema, table_name)
           WHERE c.column_name = 'org_id' AND c.table_schema IN ('public', 'staging') AND t.table_type = 'BASE TABLE'
           ORDER BY 1`,
        )
      ).rows.map((r) => r.name),
    );
  });

  it("can't read, update or delete any of A's rows", async () => {
    expect(tables.length).toBeGreaterThanOrEqual(6);
    const A = alice.orgId;
    const B = bob.orgId;
    const results = await asCompany(B, async (db) => {
      const out: Record<string, number | "denied"> = {};
      for (const table of tables) {
        out[`${table}: read A's rows`] = await attempt(db, `SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [A]);
        out[`${table}: read anyone else's rows`] = await attempt(db, `SELECT count(*)::int AS n FROM ${table} WHERE org_id <> $1`, [B]);
        out[`${table}: update A's rows`] = await attempt(db, `UPDATE ${table} SET org_id = org_id WHERE org_id = $1`, [A]);
        out[`${table}: delete A's rows`] = await attempt(db, `DELETE FROM ${table} WHERE org_id = $1`, [A]);
      }
      return out;
    });
    const got = Object.entries(results).filter(([, r]) => r !== 0 && r !== "denied");
    expect(got).toEqual([]);
  });

  it("can't write a row for A into any table", async () => {
    const A = alice.orgId;
    const inserts: Record<string, [string, unknown[]]> = {
      "public.categories": ["INSERT INTO categories (org_id, name) VALUES ($1, 'Matrix')", [A]],
      "public.customers": ["INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Matrix', 'matrix@example.com', 'X')", [A]],
      "public.products": ["INSERT INTO products (org_id, category_id, name, list_price) VALUES ($1, $2, 'Matrix', 1)", [A, aIds.category]],
      "public.orders": ["INSERT INTO orders (org_id, order_number, customer_id, order_date) VALUES ($1, 'MATRIX-1', $2, '2026-12-01')", [A, aIds.customer]],
      "public.order_items": ["INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, $3, 1, 1)", [A, aIds.order, aIds.otherProduct]],
      "staging.flat_sales": ["INSERT INTO staging.flat_sales (org_id, order_number, product_name) VALUES ($1, 'MATRIX-1', 'Matrix')", [A]],
      "public.company_settings": [
        "INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by) VALUES ($1, 'USD', 1, 1, 'matrix')",
        [A],
      ],
      "public.company_playbooks": ["INSERT INTO company_playbooks (org_id, updated_by) VALUES ($1, 'matrix')", [A]],
      "public.policy_documents": [
        "INSERT INTO policy_documents (org_id, document_id, title, content_sha256, updated_by) VALUES ($1, 'matrix', 'Matrix', repeat('b', 64), 'matrix')",
        [A],
      ],
      "public.policy_passages": [
        "INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model) VALUES ($1, 'secret-policy', 5, 'Matrix', $2::vector, 'matrix')",
        [A, MATRIX_VECTOR],
      ],
      // Step 12: a new import in A's company, and an item in A's import.
      "public.imports": ["INSERT INTO imports (org_id, import_id, started_by, total_items, total_lines, batches) VALUES ($1, gen_random_uuid(), 'matrix', 1, 1, 1)", [A]],
      "public.import_items": [
        "INSERT INTO import_items (org_id, import_id, item, order_number, csv_lines, outcome, reason) VALUES ($1, $2, 2, 'MATRIX-2', '3', 'failed', 'matrix')",
        [A, aIds.importId],
      ],
      // Step 13: a new report in A's company, and a part in A's report.
      "public.sales_reports": ["INSERT INTO sales_reports (org_id, report_id, started_by, year) VALUES ($1, gen_random_uuid(), 'matrix', 2026)", [A]],
      "public.sales_report_parts": [
        "INSERT INTO sales_report_parts (org_id, report_id, page_no, dimension, item_key, sales, orders, units) VALUES ($1, $2, 2, 'month', '2026-02', 1, 1, 1)",
        [A, aIds.reportId],
      ],
      // Step 15: a counter for A's company (it has one, but the policy answers first), and an event in its outbox.
      "public.event_counters": ["INSERT INTO event_counters (org_id) VALUES ($1)", [A]],
      "public.events": [
        "INSERT INTO events (org_id, seq, name, data, dedupe_key, actor_id, request_id) VALUES ($1, 2, 'order.created', '{}'::jsonb, 'matrix-2', 'matrix', gen_random_uuid())",
        [A],
      ],
      // public.tenants isn't here on purpose: the connector role has no INSERT on it at all.
    };
    for (const table of tables) {
      const insert = inserts[table];
      if (!insert) {
        // A table with an org_id this matrix doesn't know how to write to.
        // The connector role mustn't be able to write it at all, then.
        const canInsert = await withOwnerDb(
          async (db) => (await db.query<{ ok: boolean }>("SELECT has_table_privilege('stockroom_app', $1::regclass, 'INSERT') AS ok", [table])).rows[0]?.ok,
        );
        expect(canInsert, `${table}: add it to this matrix's inserts`).toBe(false);
        continue;
      }
      const result = await asCompany(bob.orgId, async (db) => {
        try {
          await db.query(...insert);
          return "written";
        } catch (error) {
          // 42501 is both "new row violates row-level security policy" and
          // "permission denied": either way, B could not write A's row.
          return (error as { code?: string }).code ?? "error";
        }
      });
      expect(result, table).toBe("42501");
    }
  });

  it("A still sees its own rows (the matrix is looking at real data)", async () => {
    const seen = await asCompany(alice.orgId, (db) => attempt(db, "SELECT count(*)::int AS n FROM orders WHERE order_number = 'SECRET-A-1'"));
    expect(seen).toBe(1);
  });
});

/**
 * Every tool, with arguments that reach every query it can run. `ownRows`
 * marks the calls whose answer must include A's marked rows when A asks.
 * `echoes` are B's own input that the tool repeats back ("No customer
 * \"Secret Customer A\" in your company"): they're removed before looking for
 * A's data, because B typing a name isn't A's data leaking.
 * `refused` marks calls B must get an error for.
 * A new tool must be added here, or the coverage test below fails.
 */
const CALLS: { tool: string; args: Record<string, unknown>; ownRows?: boolean; echoes?: string[]; refused?: boolean }[] = [
  { tool: "describe_schema", args: {} },
  ...QUESTION_NAMES.map((question) => ({
    tool: "answer_business_question",
    args: { question, limit: 50 },
    ownRows: ["top_products", "best_customers", "revenue_by_city", "inactive_customers", "slow_moving_products"].includes(question),
  })),
  ...COMPARISON_NAMES.map((comparison) => ({ tool: "compare_designs", args: { comparison }, ownRows: comparison === "revenue_by_city" })),
  { tool: "list_orders", args: { limit: 50 }, ownRows: true },
  { tool: "list_orders", args: { customer: "secret" }, ownRows: true },
  { tool: "list_orders", args: { product: "secret" }, ownRows: true },
  ...GROUP_BY.map((group_by) => ({ tool: "get_sales_summary", args: { group_by, limit: 24 }, ownRows: group_by !== "month" })),
  { tool: "list_company_members", args: {} },
  // Step 8: B searches with A's exact words. The tools never repeat the
  // question, but it is removed before looking for A's data all the same.
  { tool: "search_sales_policy", args: { question: SECRET_RULE }, ownRows: true, echoes: [SECRET_RULE] },
  { tool: "find_products", args: { description: SECRET_DESCRIPTION, limit: 5 }, ownRows: true, echoes: [SECRET_DESCRIPTION] },
  // B (an admin of its own company) writes a document with A's document ID:
  // it is B's own document, and A's stays as it was (checked below).
  { tool: "add_policy_document", args: { document_id: "secret-policy", text: "# Matrix policy\n\n1. B's own rule about delivery times." } },
  // Step 7: companies, settings and members. B is an admin of its own company.
  { tool: "list_my_companies", args: {} },
  { tool: "get_company_settings", args: {}, ownRows: true },
  { tool: "update_company_settings", args: { currency: "USD", fiscal_year_start_month: 1, sales_threshold: 1 } },
  // Step 10: changes one field; the answer is the whole playbook, so A's marked target shows for A only.
  { tool: "update_company_playbook", args: { yearly_sales_target: 1 }, ownRows: true },
  { tool: "invite_member", args: { email: "matrix-invitee@example.com" } },
  // Removing A's admin from B's company: she isn't in it, and the answer says only that.
  { tool: "remove_member", args: { email: "ALICE_EMAIL" }, refused: true },
  // create_order as B, pointing at A's customer, by name and by email, and at A's product.
  {
    tool: "create_order",
    args: { order_number: "MATRIX-1", customer: "Secret Customer A", lines: [{ product: "Sugar 1kg", quantity: 1 }] },
    echoes: ["Secret Customer A"],
    refused: true,
  },
  {
    tool: "create_order",
    args: { order_number: "MATRIX-2", customer: "secret-a@example.com", lines: [{ product: "Sugar 1kg", quantity: 1 }] },
    echoes: ["secret-a@example.com"],
    refused: true,
  },
  {
    tool: "create_order",
    args: { order_number: "MATRIX-3", customer: "Lahore Mart", lines: [{ product: "Secret Product A", quantity: 1 }] },
    echoes: ["Secret Product A"],
    refused: true,
  },
  // Step 9: the order form. B's pickers list only B's customers and
  // products, also when B searches with A's words; the form's pre-fill only
  // repeats what B typed.
  { tool: "get_order_form_options", args: {} },
  { tool: "get_order_form_options", args: { search: "secret" }, ownRows: true },
  { tool: "open_order_form", args: { customer: "Secret Customer A", lines: [{ product: "Secret Product A", quantity: 1 }] }, echoes: ["Secret Customer A", "Secret Product A"] },
  // Step 11: the draft tools. B's draft is B's own object (org:<B>:user:<bob>);
  // A's customer and product are unknown names there, and nothing names A's draft.
  { tool: "add_to_draft", args: { customer: "Secret Customer A" }, echoes: ["Secret Customer A"], refused: true },
  { tool: "add_to_draft", args: { lines: [{ product: "Secret Product A", quantity: 1 }] }, echoes: ["Secret Product A"], refused: true },
  { tool: "view_draft", args: {} },
  { tool: "submit_draft", args: { order_number: "SECRET-A-1" }, echoes: ["SECRET-A-1"], refused: true },
  { tool: "clear_draft", args: {} },
  // Step 12: B imports orders naming A's customer and product. The tool only
  // queues them (the consumer later fails them as unknown names in B's
  // company) and answers with counts, never with A's data.
  {
    tool: "bulk_import_orders",
    args: { csv: "order_number,order_date,customer,product,quantity\nMATRIX-5,,Secret Customer A,Secret Product A,1\n" },
    echoes: ["Secret Customer A", "Secret Product A"],
  },
  // B's own latest import, then A's import by its ID (filled in below): "not found".
  // B's import may have finished by now, and then its failure repeats the names
  // B typed in the CSV above ("No customer \"Secret Customer A\" in your company").
  { tool: "get_import_status", args: {}, echoes: ["Secret Customer A", "Secret Product A"] },
  { tool: "get_import_status", args: { import_id: "A_IMPORT" }, refused: true },
  // Step 15: A's outbox names its secret order. B asks for the newest, and with a cursor from before A's event.
  { tool: "list_recent_events", args: {}, ownRows: true },
  { tool: "list_recent_events", args: { after: "0", limit: 50 }, ownRows: true },
  // Step 13: B starts its own report (the run reads B's company only), then
  // asks for A's report by its ID (filled in below): "not found".
  { tool: "start_sales_report", args: { year: 2026 } },
  { tool: "get_report_status", args: {} },
  { tool: "get_report_status", args: { report_id: "A_REPORT" }, refused: true },
  // B is an admin of B, not of A: approving A's report by its ID is "not found".
  { tool: "approve_report", args: { report_id: "A_REPORT" }, refused: true },
  // Step 14: the same report through generate_sales_report (no Tasks declared
  // here, so a plain answer). Another year, so it doesn't meet B's running 2026 report.
  { tool: "generate_sales_report", args: { year: 2025 } },
  // ...and B can't cancel A's report either (the tasks/cancel fallback).
  { tool: "cancel_sales_report", args: { report_id: "A_REPORT" }, refused: true },
  // A's order number is free in B's company: B can use it, and sees only its own order.
  {
    tool: "create_order",
    args: { order_number: "SECRET-A-1", customer: "Lahore Mart", lines: [{ product: "Sugar 1kg", quantity: 1 }] },
    echoes: ["SECRET-A-1"],
  },
];

async function call(c: Connection, tool: string, args: Record<string, unknown>): Promise<string> {
  // A's email is only known once she has signed up.
  if (args.email === "ALICE_EMAIL") args = { ...args, email: alice.email };
  const reply = await rpc(c.accessToken, "tools/call", { name: tool, arguments: args }, tool);
  expect(reply.error, `${tool} ${JSON.stringify(args)}`).toBeUndefined();
  return JSON.stringify(reply.result);
}

// 10 minutes: one call per tool, in turn, against Neon; step 14 added more tools and calls.
describe("data matrix: every tool, as company B", { timeout: 600_000 }, () => {
  it("covers every tool the server lists", async () => {
    const reply = await rpc(bob.accessToken, "tools/list", {});
    const listed = (reply.result?.tools as { name: string }[]).map((t) => t.name).sort();
    expect([...new Set(CALLS.map((c) => c.tool))].sort()).toEqual(listed);
  });

  it("finds nothing of A's in any tool's answer", async () => {
    for (const { tool, args: listed, echoes, refused } of CALLS) {
      const args =
        listed.import_id === "A_IMPORT"
          ? { ...listed, import_id: aIds.importId }
          : listed.report_id === "A_REPORT"
            ? { ...listed, report_id: aIds.reportId }
            : listed;
      let answer = await call(bob, tool, args);
      if (args.email === "ALICE_EMAIL") answer = answer.split(alice.email).join("");
      if (refused !== undefined) expect(answer.includes('"isError":true'), `${tool} ${JSON.stringify(args)} refused`).toBe(refused);
      for (const echo of echoes ?? []) answer = answer.split(echo).join("");
      expect(answer, `${tool} ${JSON.stringify(args)}`).not.toMatch(MARKER);
      expect(answer, `${tool} ${JSON.stringify(args)}`).not.toContain(alice.orgId);
      expect(answer, `${tool} ${JSON.stringify(args)}`).not.toContain(alice.userId);
    }
  });

  it("tasks/get for A's report, asked by B, is \"not found\" (step 14)", async () => {
    const _meta = { "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/tasks": {} } } };
    const reply = await rpc(bob.accessToken, "tasks/get", { taskId: aIds.reportId, _meta }, aIds.reportId);
    expect(reply.result).toBeUndefined();
    expect(reply.error?.code).toBe(-32602);
    expect(JSON.stringify(reply)).not.toContain(alice.orgId);
  });

  it("tasks/cancel and tasks/update for A's report, sent by B, are \"not found\" and change nothing (step 14)", async () => {
    const _meta = {
      "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/tasks": {} }, elicitation: { form: {} } },
    };
    const statusOfA = () =>
      withOwnerDb(
        async (db) => (await db.query<{ status: string }>("SELECT status FROM sales_reports WHERE org_id = $1 AND report_id = $2", [alice.orgId, aIds.reportId])).rows[0]?.status,
        { tenant: alice.orgId },
      );
    expect(await statusOfA()).toBe("running");
    const cancel = await rpc(bob.accessToken, "tasks/cancel", { taskId: aIds.reportId, _meta }, aIds.reportId);
    const update = await rpc(
      bob.accessToken,
      "tasks/update",
      { taskId: aIds.reportId, inputResponses: { "confirm-size": { action: "accept", content: { confirm: true } } }, _meta },
      aIds.reportId,
    );
    for (const reply of [cancel, update]) {
      expect(reply.result).toBeUndefined();
      expect(reply.error?.code).toBe(-32602);
      expect(JSON.stringify(reply)).not.toContain(alice.orgId);
    }
    // A's report is just as it was: B's cancel never reached the row (or the run).
    expect(await statusOfA()).toBe("running");
  });

  it("while A, asking the same tools, finds its own rows", async () => {
    for (const { tool, args, ownRows } of CALLS) {
      if (!ownRows) continue;
      const answer = await call(alice, tool, args);
      expect(answer, `${tool} ${JSON.stringify(args)} should show A's own marked rows`).toMatch(MARKER);
    }
  });
});
