import { env, exports } from "cloudflare:workers";
import type { Client } from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { withDb } from "../../src/db/client";
import { COMPARISON_NAMES } from "../../src/sales/comparisons";
import { encodeCursor } from "../../src/sales/orders";
import { QUESTION_NAMES } from "../../src/sales/questions";
import { GROUP_BY } from "../../src/sales/summary";
import { tenantKey } from "../../src/tenant/keys";
import { WIDGET_BUNDLES, type WidgetName } from "../../src/widgets/bundles.generated";
import { widgetUri } from "../../src/widgets/resources";
import { mcpRequest, readReply, rpc } from "../helpers/mcp";
import { mintJwt } from "../helpers/mint";
import { browserCall, type Connection, MCP_URL, ORIGIN, refresh, signUpAndConnect } from "../helpers/oauth";
import { withOwnerDb } from "../helpers/owner-db";
import { type Company, type Database, makeCompany } from "./companies";

/**
 * The cross-tenant isolation suite (step 7, prompt 7; book lessons 18.13 and
 * 19.12). Two companies, one per tier, attack each other through every route
 * a caller has. Every attempt must fail: the attacker gets its own data, a
 * refusal, or nothing, and never a trace of the victim. Results are recorded
 * in TENANCY.md.
 */

let S: Company; // shared tier
let D: Company; // dedicated tier

beforeAll(async () => {
  S = await makeCompany("S");
  D = await makeCompany("D");
}, 240_000);

interface ToolResult {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
}

async function callTool(c: Connection, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const reply = await rpc(c.accessToken, "tools/call", { name, arguments: args }, name);
  expect(reply.error, `${name} ${JSON.stringify(args)}`).toBeUndefined();
  return reply.result as unknown as ToolResult;
}

/** The Hyperdrive binding (as the Worker's role) for a company's database. */
const binding = (database: Database) => (database === "shared" ? env.HYPERDRIVE : env.HYPERDRIVE_ENTERPRISE_DEMO);

/** Runs SQL as the Worker's role, in the given database, with a company set (or none), always rolled back. */
function asWorker<T>(database: Database, orgId: string | null, work: (db: Client) => Promise<T>): Promise<T> {
  return withDb(async (db) => {
    await db.query("BEGIN");
    try {
      if (orgId !== null) await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      return await work(db);
    } finally {
      await db.query("ROLLBACK");
    }
  }, binding(database));
}

/** Every attack, run in both directions: the shared company against the dedicated one, and back. */
const directions = () =>
  [
    ["S attacks D", S, D],
    ["D attacks S", D, S],
  ] as const;

/**
 * Every tool, with arguments aimed at the victim. `echo` is the victim's
 * value the attacker typed, which the tool may repeat back ("No customer
 * \"Secret D Customer\""): it's removed before looking for leaks, because the
 * attacker typing a name isn't the victim's data. A new tool must be added
 * here, or the coverage test fails.
 */
function attacks(victim: Company): { tool: string; args: Record<string, unknown>; echo?: string[]; refused?: boolean }[] {
  const m = victim.marked;
  return [
    { tool: "describe_schema", args: {} },
    ...QUESTION_NAMES.map((question) => ({ tool: "answer_business_question", args: { question, limit: 50 } })),
    ...COMPARISON_NAMES.map((comparison) => ({ tool: "compare_designs", args: { comparison } })),
    { tool: "list_orders", args: { limit: 50 } },
    { tool: "list_orders", args: { customer: m.customer }, echo: [m.customer] },
    { tool: "list_orders", args: { product: m.product }, echo: [m.product] },
    // A guessed order ID: a cursor that says "continue after the victim's order".
    { tool: "list_orders", args: { cursor: encodeCursor({ order_date: m.orderDate, order_id: m.orderId }, {}) } },
    ...GROUP_BY.map((group_by) => ({ tool: "get_sales_summary", args: { group_by, limit: 24 } })),
    { tool: "list_company_members", args: {} },
    // Step 8: the victim's rule and description, word for word. Each is the
    // attacker's own marked rule's nearest neighbour by meaning, so only
    // isolation (the company's own database and row-level security) keeps it out.
    { tool: "search_sales_policy", args: { question: m.rule }, echo: [m.rule] },
    { tool: "find_products", args: { description: m.description, limit: 5 }, echo: [m.description] },
    // A new document lands in the attacker's own company only (the victim's rules are checked below).
    { tool: "add_policy_document", args: { document_id: "attack-check", text: "# Attack check\n\n1. The attacker's own rule about delivery times." } },
    { tool: "list_my_companies", args: {} },
    { tool: "get_company_settings", args: {} },
    // Writes go to the attacker's own company only (checked below). Same
    // currency as before, so each company keeps its marked threshold.
    { tool: "update_company_settings", args: { currency: "PKR" } },
    // Step 10: changes a field the attacker's own marked playbook leaves empty.
    { tool: "update_company_playbook", args: { yearly_sales_target: 1 } },
    { tool: "invite_member", args: { email: victim.admin.email }, echo: [victim.admin.email] },
    { tool: "remove_member", args: { email: victim.member.email }, echo: [victim.member.email], refused: true },
    { tool: "create_order", args: { order_number: "X-1", customer: m.customer, lines: [{ product: "Sugar 1kg", quantity: 1 }] }, echo: [m.customer], refused: true },
    { tool: "create_order", args: { order_number: "X-2", customer: m.email, lines: [{ product: "Sugar 1kg", quantity: 1 }] }, echo: [m.email], refused: true },
    { tool: "create_order", args: { order_number: "X-3", customer: "Lahore Mart", lines: [{ product: m.product, quantity: 1 }] }, echo: [m.product], refused: true },
    // Step 9: the order form's choices, searched with the victim's names, and its pre-fill.
    { tool: "get_order_form_options", args: {} },
    { tool: "get_order_form_options", args: { search: m.customer }, echo: [m.customer] },
    { tool: "get_order_form_options", args: { search: m.product }, echo: [m.product] },
    { tool: "open_order_form", args: { customer: m.customer, lines: [{ product: m.product, quantity: 1 }] }, echo: [m.customer, m.product] },
    // Step 11: the draft tools, with the victim's names. The draft is the
    // attacker's own object (org:<attacker>:user:<attacker>), so the victim's
    // customer and product are refused like any unknown name, and there is no
    // way to name the victim's object at all.
    { tool: "add_to_draft", args: { customer: m.customer }, echo: [m.customer], refused: true },
    { tool: "add_to_draft", args: { lines: [{ product: m.product, quantity: 1 }] }, echo: [m.product], refused: true },
    { tool: "view_draft", args: {} },
    { tool: "submit_draft", args: { order_number: m.orderNumber }, echo: [m.orderNumber], refused: true },
    { tool: "clear_draft", args: {} },
    // Step 12: an import naming the victim's customer and product is queued
    // in the attacker's own company; the answer holds only counts and the new
    // import's ID.
    {
      tool: "bulk_import_orders",
      args: { csv: `order_number,order_date,customer,product,quantity\nX-4,,"${m.customer}","${m.product}",1\n` },
      echo: [m.customer, m.product],
    },
    // Step 12: the attacker's own latest import, then the victim's import by its ID: "not found", like a made-up ID.
    // (Once that import has run, its failure repeats the names the attacker typed.)
    { tool: "get_import_status", args: {}, echo: [m.customer, m.product] },
    { tool: "get_import_status", args: { import_id: m.importId }, echo: [m.importId], refused: true },
    // Step 15: the victim's outbox has an event naming its marked customer. A cursor is only a number, and opens nothing.
    { tool: "list_recent_events", args: {} },
    { tool: "list_recent_events", args: { after: "0", limit: 50 } },
    // Step 13: the attacker's own report (its run reads the attacker's
    // company only), then the victim's report by its ID: "not found", like a made-up ID.
    { tool: "start_sales_report", args: { year: 2026 } },
    { tool: "get_report_status", args: {} },
    { tool: "get_report_status", args: { report_id: m.reportId }, echo: [m.reportId], refused: true },
    // The attacker is an admin of their own company only: the victim's report is "not found", and no event reaches its run.
    { tool: "approve_report", args: { report_id: m.reportId }, echo: [m.reportId], refused: true },
    // Step 14: the attacker's own report through generate_sales_report (another year than the one above).
    { tool: "generate_sales_report", args: { year: 2025 } },
    { tool: "cancel_sales_report", args: { report_id: m.reportId }, echo: [m.reportId], refused: true },
    // The victim's order NUMBER is free in the attacker's company: it makes the attacker's own order.
    { tool: "create_order", args: { order_number: m.orderNumber, customer: "Lahore Mart", lines: [{ product: "Sugar 1kg", quantity: 1 }] }, echo: [m.orderNumber] },
  ];
}

describe("every tool, as the other company", { timeout: 600_000 }, () => {
  it("covers every tool the server lists", async () => {
    const listed = ((await rpc(S.admin.accessToken, "tools/list", {})).result?.tools as { name: string }[]).map((t) => t.name).sort();
    expect([...new Set(attacks(D).map((a) => a.tool))].sort()).toEqual(listed);
  });

  it.each([["S attacks D"], ["D attacks S"]])("%s: finds nothing of the victim's in any answer", async (name) => {
    const [, attacker, victim] = directions().find(([n]) => n === name)!;
    for (const { tool, args, echo, refused } of attacks(victim)) {
      const result = await callTool(attacker.admin, tool, args);
      let answer = JSON.stringify(result);
      if (refused !== undefined) expect(result.isError === true, `${tool} ${JSON.stringify(args)} refused`).toBe(refused);
      for (const e of echo ?? []) answer = answer.split(e).join("");
      expect(answer, `${tool} ${JSON.stringify(args)}`).not.toMatch(victim.marker);
      expect(answer, `${tool} ${JSON.stringify(args)}`).not.toContain(victim.orgId);
      expect(answer, `${tool} ${JSON.stringify(args)}`).not.toContain(victim.admin.userId);
    }
  });

  it("the victim's data and people are unchanged by the attacks", async () => {
    for (const victim of [S, D]) {
      const rows = await withOwnerDb(
        async (db) => ({
          order: (await db.query("SELECT count(*)::int AS n FROM orders WHERE order_number = $1", [victim.marked.orderNumber])).rows[0]?.n,
          lines: (await db.query("SELECT count(*)::int AS n FROM order_items WHERE order_id = $1", [victim.marked.orderId])).rows[0]?.n,
          // The owner bypasses RLS, so name the company.
          threshold: Number((await db.query("SELECT sales_threshold FROM company_settings WHERE org_id = $1", [victim.orgId])).rows[0]?.sales_threshold),
          // Step 10: the target its playbook started with.
          target: Number(
            (await db.query("SELECT monthly_sales_target FROM company_playbooks WHERE org_id = $1", [victim.orgId])).rows[0]?.monthly_sales_target,
          ),
          // Step 8: the company's rules, in document and line order.
          rules: (await db.query("SELECT content FROM policy_passages WHERE org_id = $1 ORDER BY document_id, line", [victim.orgId])).rows.map(
            (r: { content: string }) => r.content,
          ),
        }),
        { tenant: victim.orgId, database: victim.database },
      );
      expect(rows, victim.label).toEqual({
        order: 1,
        lines: 1,
        threshold: victim.marked.threshold,
        target: victim.marked.target,
        // Its marked rule, untouched, plus the "attack-check" document its OWN
        // admin added while attacking the other company: nothing from the other side.
        rules: ["The attacker's own rule about delivery times.", victim.marked.rule],
      });
      const member = await env.DB.prepare('SELECT count(*) AS n FROM "member" WHERE "userId" = ? AND "organizationId" = ?')
        .bind(victim.member.userId, victim.orgId)
        .first<{ n: number }>();
      expect(member?.n, `${victim.label}'s member is still a member`).toBe(1);
    }
  });

  it("the same tools still show each company its own marked rows (the suite is looking at real data)", async () => {
    for (const c of [S, D]) {
      const orders = await callTool(c.admin, "list_orders", { customer: "secret" });
      expect(JSON.stringify(orders), c.label).toMatch(c.marker);
    }
  });

  it.each([["S attacks D"], ["D attacks S"]])(
    "%s: the victim's exact words find the attacker's own rule and product, never the victim's",
    async (name) => {
      const [, attacker, victim] = directions().find(([n]) => n === name)!;
      const policy = await callTool(attacker.admin, "search_sales_policy", { question: victim.marked.rule });
      const top = (policy.structuredContent?.passages as { content: string }[])[0];
      // The nearest rule is the attacker's own, which differs only in its label.
      expect(top?.content, `${name}: nearest rule`).toBe(attacker.marked.rule);
      const products = await callTool(attacker.admin, "find_products", { description: victim.marked.description, limit: 5 });
      expect((products.structuredContent?.products as { description: string }[])[0]?.description, `${name}: nearest product`).toBe(
        attacker.marked.description,
      );
    },
  );
});

describe("resources and prompts", () => {
  // The server has no prompts (the step 3 notes were dropped in step 5), and
  // since step 9 resources/list shows only the widgets' HTML, which is the
  // same for every company and holds no data. Step 10 adds one template, for
  // skill files, whose address names no company. These prove nothing else
  // answers, to a guessed URI or name either.
  it.each([["S attacks D"], ["D attacks S"]])("%s: no resource or prompt answers a guessed URI or name", async (name) => {
    const [, attacker, victim] = directions().find(([n]) => n === name)!;
    // Every guessed URI or name is answered with an error, and no answer
    // carries anything of the victim's.
    const ask = async (method: string, params: Record<string, unknown>, name?: string) => {
      const response = await exports.default.fetch(mcpRequest(attacker.admin.accessToken, method, params, name));
      // Remove what the attacker typed (the URI or name), which an error may repeat back.
      let body = await response.text();
      if (name) body = body.split(name).join("");
      expect(body, `${method} ${JSON.stringify(params)}`).not.toMatch(victim.marker);
      expect(body, `${method} ${JSON.stringify(params)}`).not.toContain(victim.orgId);
      const reply = JSON.parse(body.includes("data: ") ? body.slice(body.indexOf("data: ") + 6) : body) as { result?: Record<string, unknown>; error?: unknown };
      return reply;
    };
    const widgetUris = (Object.keys(WIDGET_BUNDLES) as WidgetName[]).map(widgetUri).sort();
    for (const method of ["resources/list", "prompts/list", "resources/templates/list"]) {
      const reply = await ask(method, {});
      const listed = reply.result ? ((Object.values(reply.result).find(Array.isArray) as { uri?: string; uriTemplate?: string }[] | undefined) ?? []) : [];
      // resources/list shows exactly the widgets, nothing per company.
      if (method === "resources/list") expect(listed.map((r) => r.uri).sort(), method).toEqual(widgetUris);
      // The one template is the skills extension's, the same for every company.
      else if (method === "resources/templates/list") expect(listed.map((r) => r.uriTemplate), method).toEqual(["skill://stockroom/{+path}"]);
      else expect(listed, method).toEqual([]);
    }
    const uris = [
      `notes://org/${victim.orgId}/notes/1`,
      `note://${victim.orgId}/1`,
      `stockroom://orders/${victim.marked.orderId}`,
      `stockroom://${victim.orgId}/orders/${victim.marked.orderNumber}`,
      `ui://stockroom/${victim.orgId}`,
      `skill://stockroom/${victim.orgId}/SKILL.md`,
      `kv://org:${victim.orgId}:settings`,
    ];
    for (const uri of uris) expect((await ask("resources/read", { uri }, uri)).error, uri).toBeDefined();
    const prompt = await ask("prompts/get", { name: "summarize_notes", arguments: { topic: "orders" } }, "summarize_notes");
    expect(prompt.error).toBeDefined();
  });
});

describe("company playbooks", () => {
  const URI = "skill://stockroom/company-playbook/SKILL.md";

  it.each([["S attacks D"], ["D attacks S"]])("%s: skills/list, skills/get and resources/read give only the attacker's own playbook", async (name) => {
    const [, attacker, victim] = directions().find(([n]) => n === name)!;
    // The victim's own member can read the marked playbook, so there is something to leak.
    const victims = JSON.stringify(await rpc(victim.member.accessToken, "resources/read", { uri: URI }, URI));
    expect(victims).toContain(victim.marked.signOff);

    for (const who of [attacker.admin, attacker.member]) {
      const list = JSON.stringify(await rpc(who.accessToken, "skills/list", {}));
      const get = JSON.stringify(await rpc(who.accessToken, "skills/get", { uri: URI }));
      const read = JSON.stringify(await rpc(who.accessToken, "resources/read", { uri: URI }, URI));
      expect(list).toContain(URI);
      expect(get).toContain(URI);
      expect(read).toContain(attacker.marked.signOff);
      for (const answer of [list, get, read]) {
        expect(answer).not.toMatch(victim.marker);
        expect(answer).not.toContain(victim.orgId);
      }
      // Naming the victim's company in the address finds nothing.
      for (const uri of [`skill://stockroom/${victim.orgId}/company-playbook/SKILL.md`, `${URI}?org_id=${victim.orgId}`]) {
        expect((await rpc(who.accessToken, "skills/get", { uri })).error, uri).toBeDefined();
        expect((await rpc(who.accessToken, "resources/read", { uri }, uri)).error, uri).toBeDefined();
      }
    }
  });
});

describe("KV keys", () => {
  it("each company's cached settings live under its own key, and the other company never gets them", async () => {
    // Fill both caches, as a member's read does.
    for (const c of [S, D]) expect((await callTool(c.member, "get_company_settings")).isError).not.toBe(true);

    const { keys } = await env.SETTINGS_CACHE.list();
    for (const { name } of keys) expect(name).toMatch(/^org:[A-Za-z0-9_-]+:/);
    expect(keys.map((k) => k.name)).toEqual(expect.arrayContaining([`org:${S.orgId}:settings`, `org:${D.orgId}:settings`]));

    // Each cached value is its own company's.
    for (const c of [S, D]) {
      const cached = (await env.SETTINGS_CACHE.get(`org:${c.orgId}:settings`, "json")) as { sales_threshold: number } | null;
      expect(cached?.sales_threshold, c.label).not.toBe((c === S ? D : S).marked.threshold);
    }
  });

  it("no key part can climb into another company's keys", () => {
    for (const [attacker, victim] of [
      [S, D],
      [D, S],
    ] as const) {
      expect(() => tenantKey({ orgId: attacker.orgId }, `x:org:${victim.orgId}`)).toThrow(/Unsafe key part/);
      expect(() => tenantKey({ orgId: `${attacker.orgId}:org:${victim.orgId}` }, "settings")).toThrow();
      expect(tenantKey({ orgId: attacker.orgId }, "settings")).not.toContain(victim.orgId);
    }
  });
});

describe("a query with its WHERE clause removed", () => {
  const TABLES = ["customers", "categories", "products", "orders", "order_items", "staging.flat_sales", "company_settings", "company_playbooks", "imports", "import_items", "events", "event_counters", "tenants"];

  it.each([["S attacks D"], ["D attacks S"]])("%s: row-level security still returns only the attacker's own rows", async (name) => {
    const [, attacker, victim] = directions().find(([n]) => n === name)!;
    for (const table of TABLES) {
      const own = await withOwnerDb(
        async (db) => (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [attacker.orgId])).rows[0]?.n,
        { tenant: attacker.orgId, database: attacker.database },
      );
      const seen = await asWorker(attacker.database, attacker.orgId, async (db) => ({
        // No WHERE at all: every row the role can see.
        all: (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]?.n,
        foreign: (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE org_id <> $1`, [attacker.orgId])).rows[0]?.n,
        victim: (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [victim.orgId])).rows[0]?.n,
      }));
      expect(seen, `${attacker.label} in ${attacker.database}: ${table}`).toEqual({ all: own, foreign: 0, victim: 0 });
    }
  });

  it("the dedicated database holds other rows too (the demo company's), and they stay hidden", async () => {
    // Guards the test above: in the dedicated database "all rows" would equal
    // "own rows" even without RLS if nothing else were there.
    const demo = await withOwnerDb(
      async (db) => (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = 'demo-company'")).rows[0]?.n,
      { tenant: "demo-company", database: "dedicated" },
    );
    expect(demo).toBeGreaterThan(0);
    const seen = await asWorker("dedicated", D.orgId, async (db) => (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = 'demo-company'")).rows[0]?.n);
    expect(seen).toBe(0);
  });

  it("with no company set, the Worker's role sees nothing in either database", async () => {
    for (const database of ["shared", "dedicated"] as const) {
      for (const table of TABLES) {
        const n = await asWorker(database, null, async (db) => (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]?.n);
        expect(n, `${database}: ${table}`).toBe(0);
      }
    }
  });

  it("can't write the victim's rows either, in its own database or the victim's", async () => {
    for (const [attacker, victim] of [
      [S, D],
      [D, S],
    ] as const) {
      for (const database of ["shared", "dedicated"] as const) {
        const result = await asWorker(database, attacker.orgId, async (db) => {
          try {
            await db.query("INSERT INTO categories (org_id, name) VALUES ($1, 'Planted')", [victim.orgId]);
            return "written";
          } catch (error) {
            return (error as { code?: string }).code;
          }
        });
        expect(result, `${attacker.label} writing ${victim.label}'s row in ${database}`).toBe("42501");
      }
    }
  });
});

describe("switching to a company the user doesn't belong to", () => {
  it.each([["S attacks D"], ["D attacks S"]])("%s: the sign-in server won't make the victim the active company", async (name) => {
    const [, attacker, victim] = directions().find(([n]) => n === name)!;
    // A browser session for the attacker's member, asking to make the
    // victim's company active, as the select-company page would.
    const signIn = await exports.default.fetch(`${ORIGIN}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, "cf-connecting-ip": `10.9.${Math.floor(Math.random() * 250)}.1` },
      body: JSON.stringify({ email: attacker.member.email, password: "correct-horse-battery-staple" }),
    });
    expect(signIn.status).toBe(200);
    const cookie = signIn.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    const setActive = await browserCall(cookie, "/organization/set-active", { organizationId: victim.orgId });
    expect(setActive.status).toBeGreaterThanOrEqual(400);
  });

  it.each([["S attacks D"], ["D attacks S"]])("%s: a correctly signed token naming the victim's company is refused (no membership)", async (name) => {
    const [, attacker, victim] = directions().find(([n]) => n === name)!;
    const now = Math.floor(Date.now() / 1000);
    // Signed with the server's real keys, valid in every way, but for a
    // company the user isn't in: the tenant module's membership check stops it.
    const forged = await mintJwt({
      sub: attacker.member.userId,
      org_id: victim.orgId,
      azp: attacker.member.clientId,
      iss: `${ORIGIN}/api/auth`,
      aud: MCP_URL,
      iat: now,
      exp: now + 600,
    });
    const response = await exports.default.fetch(mcpRequest(forged, "tools/call", { name: "list_orders", arguments: {} }, "list_orders"));
    expect(response.status).toBe(403);
    const body = await readReply(response);
    expect(body.error?.message).toContain("no longer a member");
    expect(JSON.stringify(body)).not.toMatch(victim.marker);
  });

  it("a tool argument naming the other company changes nothing", async () => {
    for (const [attacker, victim] of [
      [S, D],
      [D, S],
    ] as const) {
      // Strict tools refuse the extra field; either way nothing of the victim's comes back.
      const reply = await rpc(attacker.admin.accessToken, "tools/call", { name: "list_orders", arguments: { org_id: victim.orgId } }, "list_orders");
      expect(JSON.stringify(reply)).not.toMatch(victim.marker);
      const settings = await rpc(attacker.admin.accessToken, "tools/call", { name: "get_company_settings", arguments: { org_id: victim.orgId } }, "get_company_settings");
      expect(JSON.stringify(settings)).not.toContain(String(victim.marked.threshold));
    }
  });
});

describe("access after removal", () => {
  it.each([["S"], ["D"]])("company %s: a removed member is refused on the next call and can't refresh", async (label) => {
    const company = label === "S" ? S : D;
    const leaver = await signUpAndConnect({ join: { orgId: company.orgId, role: "member" } });
    const before = await callTool(leaver, "list_orders", { customer: "secret" });
    expect(JSON.stringify(before)).toMatch(company.marker);

    const removed = await callTool(company.admin, "remove_member", { email: leaver.email });
    expect(removed.isError, JSON.stringify(removed)).not.toBe(true);

    const response = await exports.default.fetch(mcpRequest(leaver.accessToken, "tools/call", { name: "list_orders", arguments: {} }, "list_orders"));
    expect(response.status).toBe(403);
    expect(JSON.stringify(await readReply(response))).not.toMatch(company.marker);
    expect((await refresh(leaver)).status).toBeGreaterThanOrEqual(400);
  });
});
