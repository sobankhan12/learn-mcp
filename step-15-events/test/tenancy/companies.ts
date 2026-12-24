import copyDemoCompany from "../../db/seed/copy-demo-company.sql?raw";
import { TEST_EMBEDDER, testEmbed, toSqlVector } from "../../src/embeddings/vectors";
import { withOwnerDb } from "../helpers/owner-db";
import { type Connection, signUpAndConnect } from "../helpers/oauth";

/**
 * The two companies the isolation suite attacks each other with:
 *
 *   S  shared tier:    its rows in the shared database (HYPERDRIVE)
 *   D  dedicated tier: its rows in its own database (HYPERDRIVE_ENTERPRISE_DEMO)
 *
 * Each gets the demo sales (so every tool has real data to return), its own
 * settings, and marked rows only it has ("Secret S ..." / "Secret D ..."), so
 * a leak shows up as the other company's marker in an answer.
 */

export type Database = "shared" | "dedicated";

export interface Company {
  label: "S" | "D";
  database: Database;
  admin: Connection;
  member: Connection;
  orgId: string;
  /** The marked order and the values only this company has. */
  marked: {
    customer: string;
    email: string;
    product: string;
    category: string;
    orderNumber: string;
    orderId: string;
    orderDate: string;
    threshold: number;
    /** Step 10: a sign-off step and a sales target only this company's playbook has. */
    signOff: string;
    target: number;
    /** Step 8: a policy rule and a product description only this company has, embedded with the test embedder. */
    rule: string;
    description: string;
    /** Step 12: a bulk import started by this company's admin, with one failed order naming the marked customer. */
    importId: string;
    /** Step 13: a built year-end report, awaiting approval, whose top customer is the marked customer. */
    reportId: string;
  };
  /** Matches any of this company's marked values in an answer. */
  marker: RegExp;
}

async function seedCompany(orgId: string, adminId: string, label: "S" | "D", database: Database): Promise<Company["marked"]> {
  // The demo sales, copied into this company inside its own database.
  await withOwnerDb(
    async (db) => {
      await db.query("BEGIN");
      await db.query("SELECT set_config('seed.target_org', $1, true)", [orgId]);
      await db.query(copyDemoCompany);
      await db.query("COMMIT");
    },
    { database },
  );

  const marked = {
    customer: `Secret ${label} Customer`,
    email: `secret-${label.toLowerCase()}@example.com`,
    product: `Secret ${label} Product`,
    category: `Secret ${label} Category`,
    orderNumber: `SECRET-${label}-1`,
    orderDate: "2026-11-30",
    threshold: label === "S" ? 111111.11 : 222222.22,
    signOff: `Secret ${label} sign-off: the warehouse cats approve every order.`,
    target: label === "S" ? 333333.33 : 444444.44,
    orderId: "",
    // Both companies' rules use the same words apart from the label, so each
    // is the other's nearest neighbour by meaning: only isolation keeps them apart.
    rule: `Secret ${label} rule: a sales rep may give a secret discount of 77% off to the warehouse cats.`,
    description: `Secret ${label} description: a velvet hat for the warehouse cats.`,
    importId: crypto.randomUUID(),
    reportId: crypto.randomUUID(),
  };
  const [ruleVector, descriptionVector] = testEmbed([marked.rule, marked.description]).map(toSqlVector);
  marked.orderId = await withOwnerDb(
    async (db) => {
      const one = async (sql: string, params: unknown[]) => Object.values((await db.query(sql, params)).rows[0] ?? {})[0] as string;
      const category = await one("INSERT INTO categories (org_id, name) VALUES ($1, $2) RETURNING category_id", [orgId, marked.category]);
      const customer = await one("INSERT INTO customers (org_id, name, email, city) VALUES ($1, $2, $3, 'Secretville') RETURNING customer_id", [
        orgId,
        marked.customer,
        marked.email,
      ]);
      const product = await one("INSERT INTO products (org_id, category_id, name, list_price) VALUES ($1, $2, $3, 999) RETURNING product_id", [
        orgId,
        category,
        marked.product,
      ]);
      const order = await one("INSERT INTO orders (org_id, order_number, customer_id, order_date) VALUES ($1, $2, $3, $4) RETURNING order_id", [
        orgId,
        marked.orderNumber,
        customer,
        marked.orderDate,
      ]);
      await db.query("INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, $3, 7, 999)", [orgId, order, product]);
      await db.query(
        "INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by) VALUES ($1, 'PKR', 7, $2, 'tenancy-suite')",
        [orgId, marked.threshold],
      );
      // Step 10: a marked playbook, which the company-playbook skill is built from.
      await db.query(
        "INSERT INTO company_playbooks (org_id, monthly_sales_target, sign_off_steps, updated_by) VALUES ($1, $2, $3::jsonb, 'tenancy-suite')",
        [orgId, marked.target, JSON.stringify([marked.signOff])],
      );
      // Step 8: a marked policy rule and product description, as the search tools see them.
      await db.query(
        "INSERT INTO policy_documents (org_id, document_id, title, content_sha256, updated_by) VALUES ($1, 'secret-policy', $2, repeat('e', 64), 'tenancy-suite')",
        [orgId, `Secret ${label} Policy`],
      );
      await db.query(
        "INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model) VALUES ($1, 'secret-policy', 4, $2, $3::vector, $4)",
        [orgId, marked.rule, ruleVector, TEST_EMBEDDER],
      );
      await db.query("UPDATE products SET description = $2, description_embedding = $3::vector, description_model = $4 WHERE product_id = $1", [
        product,
        marked.description,
        descriptionVector,
        TEST_EMBEDDER,
      ]);
      // Step 12: the admin's import, whose one order failed naming the marked customer.
      await db.query("INSERT INTO imports (org_id, import_id, started_by, total_items, total_lines, batches) VALUES ($1, $2, $3, 1, 1, 1)", [
        orgId,
        marked.importId,
        adminId,
      ]);
      await db.query(
        "INSERT INTO import_items (org_id, import_id, item, order_number, csv_lines, outcome, reason) VALUES ($1, $2, 1, $3, '2', 'failed', $4)",
        [orgId, marked.importId, marked.orderNumber, `No customer "${marked.customer}" in your company.`],
      );
      // Step 15: an event in its outbox, naming the marked customer and order.
      await db.query("INSERT INTO event_counters (org_id, last_seq) VALUES ($1, 1)", [orgId]);
      await db.query(
        `INSERT INTO events (org_id, seq, name, data, dedupe_key, actor_id, request_id)
         VALUES ($1, 1, 'order.created', $2::jsonb, 'marked', $3, gen_random_uuid())`,
        [orgId, JSON.stringify({ order_id: order, order_number: marked.orderNumber, customer: marked.customer, total: 6993 }), adminId],
      );
      // Step 13: the admin's finished report, naming the marked customer and product.
      const report = {
        year: 2026,
        total_sales: "6993.00",
        total_orders: 1,
        total_units: 7,
        months: Array.from({ length: 12 }, (_, i) => ({ month: `2026-${String(i + 1).padStart(2, "0")}`, sales: i === 10 ? "6993.00" : "0.00", orders: i === 10 ? 1 : 0 })),
        best_month: "2026-11",
        top_products: [{ product: marked.product, sales: "6993.00", orders: 1, units: 7 }],
        top_customers: [{ customer: marked.customer, sales: "6993.00", orders: 1 }],
      };
      await db.query(
        "INSERT INTO sales_reports (org_id, report_id, started_by, year, status, current_step, report) VALUES ($1, $2, $3, 2026, 'awaiting_approval', 'save-report', $4::jsonb)",
        [orgId, marked.reportId, adminId, JSON.stringify(report)],
      );
      return String(order);
    },
    { tenant: orgId, database },
  );
  return marked;
}

/** Signs up an admin (whose personal company becomes the company) and a member, places and seeds it. */
export async function makeCompany(label: "S" | "D"): Promise<Company> {
  const database: Database = label === "S" ? "shared" : "dedicated";
  const admin = await signUpAndConnect();
  const member = await signUpAndConnect({ join: { orgId: admin.orgId, role: "member" } });
  if (database === "dedicated") {
    // The operator's placement (npm run tenant:set-tier), in the shared database.
    await withOwnerDb(
      (db) =>
        db.query("INSERT INTO tenants (org_id, tier, database_binding, reason) VALUES ($1, 'dedicated', 'HYPERDRIVE_ENTERPRISE_DEMO', 'Isolation suite')", [
          admin.orgId,
        ]),
      { tenant: admin.orgId },
    );
  }
  const marked = await seedCompany(admin.orgId, admin.userId, label, database);
  const marker = new RegExp(
    [
      ...[marked.customer, marked.email, marked.product, marked.category, marked.orderNumber, marked.threshold.toFixed(2), String(marked.threshold), String(marked.target)].map((v) =>
        v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      ),
      // Steps 8 and 10: the marked rule, its document's title, the product description and the sign-off step.
      `Secret ${label} (rule|description|Policy|sign-off)`,
    ].join("|"),
    "i",
  );
  return { label, database, admin, member, orgId: admin.orgId, marked, marker };
}
