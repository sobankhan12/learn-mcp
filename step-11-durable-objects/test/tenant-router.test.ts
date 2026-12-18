import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { withDb } from "../src/db/client";
import { mcpRequest, readReply, rpc } from "./helpers/mcp";
import { type Connection, signUpAndConnect } from "./helpers/oauth";
import { withOwnerDb } from "./helpers/owner-db";

/**
 * The tenant router (step 7, prompt 4). Two companies:
 *   ent: dedicated tier, its rows in its own database (HYPERDRIVE_ENTERPRISE_DEMO)
 *   shr: shared tier, its rows in the shared database (HYPERDRIVE)
 * The same tools, with the same SQL, must reach the right database for each.
 */

const BUSINESS_TABLES = ["customers", "categories", "products", "orders", "order_items", "staging.flat_sales"];

interface ToolResult {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
}

async function callTool(c: Connection, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const reply = await rpc(c.accessToken, "tools/call", { name, arguments: args }, name);
  expect(reply.error).toBeUndefined();
  return reply.result as unknown as ToolResult;
}

/** Places a company in the shared tenants table, as the operator script does. */
async function place(orgId: string, tier: "shared" | "dedicated", binding: string | null) {
  await withOwnerDb(
    (db) =>
      db.query(
        `INSERT INTO tenants (org_id, tier, database_binding, reason) VALUES ($1, $2, $3, $4)
         ON CONFLICT (org_id) DO UPDATE SET tier = EXCLUDED.tier, database_binding = EXCLUDED.database_binding, reason = EXCLUDED.reason`,
        [orgId, tier, binding, tier === "dedicated" ? "Test: contract requires its own database" : null],
      ),
    { tenant: orgId },
  );
}

/** One marked order for a company, in the given database. */
async function seedMarked(orgId: string, database: "shared" | "dedicated", label: string) {
  await withOwnerDb(
    async (db) => {
      const one = async (sql: string, params: unknown[]) => Object.values((await db.query(sql, params)).rows[0] ?? {})[0] as string;
      const category = await one("INSERT INTO categories (org_id, name) VALUES ($1, $2) RETURNING category_id", [orgId, `${label} Category`]);
      const customer = await one("INSERT INTO customers (org_id, name, email, city) VALUES ($1, $2, $3, 'Karachi') RETURNING customer_id", [
        orgId,
        `${label} Customer`,
        `${label.toLowerCase()}@example.com`,
      ]);
      const product = await one("INSERT INTO products (org_id, category_id, name, list_price) VALUES ($1, $2, $3, 42) RETURNING product_id", [
        orgId,
        category,
        `${label} Widget`,
      ]);
      const order = await one("INSERT INTO orders (org_id, order_number, customer_id, order_date) VALUES ($1, $2, $3, '2026-12-01') RETURNING order_id", [
        orgId,
        `${label.toUpperCase()}-1`,
        customer,
      ]);
      await db.query("INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, $3, 3, 42)", [orgId, order, product]);
    },
    { tenant: orgId, database },
  );
}

/** How many rows a company has in each business table of one database. */
async function rowCounts(orgId: string, database: "shared" | "dedicated"): Promise<Record<string, number>> {
  return withOwnerDb(
    async (db) => {
      const counts: Record<string, number> = {};
      for (const table of BUSINESS_TABLES) {
        counts[table] = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [orgId])).rows[0]?.n ?? -1;
      }
      return counts;
    },
    { tenant: orgId, database },
  );
}

const orderNumbers = (result: ToolResult) => ((result.structuredContent?.orders ?? []) as { order_number: string }[]).map((o) => o.order_number);

let ent: Connection;
let shr: Connection;

beforeAll(async () => {
  ent = await signUpAndConnect();
  shr = await signUpAndConnect();
  await place(ent.orgId, "dedicated", "HYPERDRIVE_ENTERPRISE_DEMO");
  await seedMarked(ent.orgId, "dedicated", "Dedicated");
  await seedMarked(shr.orgId, "shared", "Shared");
});

describe("tenant router", () => {
  it("serves a dedicated company from its own database, and a shared one from the shared database", async () => {
    expect(orderNumbers(await callTool(ent, "list_orders"))).toEqual(["DEDICATED-1"]);
    expect(orderNumbers(await callTool(shr, "list_orders"))).toEqual(["SHARED-1"]);
  });

  it("keeps the dedicated company's rows out of the shared database entirely", async () => {
    const shared = await rowCounts(ent.orgId, "shared");
    expect(Object.values(shared).every((n) => n === 0), JSON.stringify(shared)).toBe(true);
    const dedicated = await rowCounts(shr.orgId, "dedicated");
    expect(Object.values(dedicated).every((n) => n === 0), JSON.stringify(dedicated)).toBe(true);
  });

  it("writes a dedicated company's new order into its own database", async () => {
    const result = await callTool(ent, "create_order", {
      order_number: "DEDICATED-2",
      customer: "Dedicated Customer",
      lines: [{ product: "Dedicated Widget", quantity: 2 }],
    });
    expect(result.isError, result.content[0]?.text).not.toBe(true);

    const count = (database: "shared" | "dedicated") =>
      withOwnerDb(
        async (db) => (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE order_number = 'DEDICATED-2'")).rows[0]?.n,
        { tenant: ent.orgId, database },
      );
    expect(await count("dedicated")).toBe(1);
    expect(await count("shared")).toBe(0);
  });

  it("runs the same tools for both tiers (the summary works in either database)", async () => {
    for (const c of [ent, shr]) {
      const result = await callTool(c, "get_sales_summary", { group_by: "customer" });
      expect(result.isError, result.content[0]?.text).not.toBe(true);
    }
  });

  it("fails closed when a company's binding doesn't exist: 503, never the shared database", async () => {
    const lost = await signUpAndConnect();
    await seedMarked(lost.orgId, "shared", "Stranded");
    await place(lost.orgId, "dedicated", "HYPERDRIVE_NOT_BOUND");

    const response = await exports.default.fetch(mcpRequest(lost.accessToken, "tools/call", { name: "list_orders", arguments: {} }, "list_orders"));
    expect(response.status).toBe(503);
    const body = await readReply(response);
    expect(body.error?.message).toContain("database is not reachable");
    expect(JSON.stringify(body)).not.toContain("STRANDED-1");

    // Back to shared, and the next call works again with the same token.
    await place(lost.orgId, "shared", null);
    expect(orderNumbers(await callTool(lost, "list_orders"))).toEqual(["STRANDED-1"]);
  });

  it("refuses a tenants row that isn't a valid placement", async () => {
    await expect(place(shr.orgId, "dedicated", null)).rejects.toThrow(/check constraint/);
    await expect(place(shr.orgId, "dedicated", "DB")).rejects.toThrow(/check constraint/);
    await expect(place(shr.orgId, "shared", "HYPERDRIVE_ENTERPRISE_DEMO")).rejects.toThrow(/check constraint/);
  });

  it("the Worker's role can read only its own company's placement and can never change it", async () => {
    const asCompany = (orgId: string, sql: string) =>
      withDb(async (db) => {
        await db.query("BEGIN");
        try {
          await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
          return await db.query(sql, [orgId]);
        } finally {
          await db.query("ROLLBACK");
        }
      });
    expect((await asCompany(shr.orgId, "SELECT org_id FROM tenants WHERE org_id <> $1 OR org_id = $1")).rows).toEqual([]);
    expect((await asCompany(ent.orgId, "SELECT tier FROM tenants WHERE org_id = $1")).rows).toEqual([{ tier: "dedicated" }]);
    // Even its own row: a tool bug must not be able to move a company.
    await expect(asCompany(ent.orgId, "UPDATE tenants SET tier = 'shared', database_binding = NULL WHERE org_id = $1")).rejects.toThrow(/permission denied/);
    await expect(asCompany(shr.orgId, "INSERT INTO tenants (org_id, tier) VALUES ($1, 'shared')")).rejects.toThrow(/permission denied/);
  });
});

describe("no tool knows which tier it uses", () => {
  // Read the source of every tool and its SQL: none of it may mention the
  // tier, the router or a Hyperdrive binding. Only src/db/ and src/tenant/ do.
  const sources = {
    ...import.meta.glob("../src/tools/*.ts", { query: "?raw", import: "default", eager: true }),
    ...import.meta.glob("../src/sales/*.ts", { query: "?raw", import: "default", eager: true }),
  } as Record<string, string>;

  it("finds the tool sources", () => {
    expect(Object.keys(sources).length).toBeGreaterThanOrEqual(10);
  });

  it.each(Object.entries(sources))("%s", (_file, source) => {
    expect(source).not.toMatch(/\btier\b|HYPERDRIVE|hyperdriveFor|placementOf|database_binding|tenants\b|withDb|from "pg"/);
  });
});

it("the test databases are two different databases", () => {
  // Guards the test setup itself: if both bindings reached the same database,
  // every routing test above could pass for the wrong reason.
  expect(env.HYPERDRIVE.connectionString).not.toBe(env.HYPERDRIVE_ENTERPRISE_DEMO.connectionString);
});
