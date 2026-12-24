import { beforeAll, describe, expect, it } from "vitest";
import copyDemoCompany from "../db/seed/copy-demo-company.sql?raw";
import { WIDGET_BUNDLES, type WidgetName } from "../src/widgets/bundles.generated";
import { confirmSizePayload, orderFormOptions, orderFormStart, ordersPage, reportStatusPayload, salesSummary, startedReportPayload } from "../src/widgets/payloads";
import { widgetUri } from "../src/widgets/resources";
import { rpc } from "./helpers/mcp";
import { type Connection, signUpAndConnect } from "./helpers/oauth";
import { withOwnerDb } from "./helpers/owner-db";

// The widgets' HTML, served as MCP Apps resources (step 9). These tests check
// what a host needs: the widget is listed, it reads back with the MCP Apps
// type, and it is one self-contained file the iframe can run.

const MCP_APP_TYPE = "text/html;profile=mcp-app";
const names = Object.keys(WIDGET_BUNDLES) as WidgetName[];

let alice: Connection;

beforeAll(async () => {
  alice = await signUpAndConnect();
  // alice's company gets a copy of the demo sales, so list_orders has full pages.
  await withOwnerDb(async (db) => {
    await db.query("BEGIN");
    await db.query("SELECT set_config('seed.target_org', $1, true)", [alice.orgId]);
    await db.query(copyDemoCompany);
    await db.query("COMMIT");
  });
});

interface Tool {
  name: string;
  _meta?: { ui?: { resourceUri?: string; visibility?: string[] } };
}

async function listTools(): Promise<Tool[]> {
  const reply = await rpc(alice.accessToken, "tools/list", {});
  expect(reply.error).toBeUndefined();
  return (reply.result?.tools ?? []) as Tool[];
}

describe("tools linked to widgets", () => {
  it.each([
    ["list_orders", "orders-table"],
    ["get_sales_summary", "sales-chart"],
    ["open_order_form", "order-form"],
    ["generate_sales_report", "task-status"],
    ["get_report_status", "task-status"],
  ] as const)("%s points at the %s widget", async (name, widget) => {
    const tool = (await listTools()).find((t) => t.name === name);
    expect(tool?._meta?.ui?.resourceUri).toBe(widgetUri(widget));
  });

  // The model picks a widget only from the tool descriptions, so each one
  // says which widget it shows and points to the other two for other asks.
  it.each([
    ["list_orders", /interactive table/, ["get_sales_summary", "open_order_form"]],
    ["get_sales_summary", /bar chart/, ["list_orders", "open_order_form"]],
    ["open_order_form", /new-order form/, ["create_order", "list_orders"]],
  ] as const)("%s's description names its widget and the alternatives", async (name, widget, others) => {
    const tool = (await listTools()).find((t) => t.name === name) as (Tool & { description?: string }) | undefined;
    expect(tool?.description).toMatch(widget);
    for (const other of others) expect(tool?.description).toContain(other);
  });

  // The host hides an "app"-only tool from the model; only the widget calls it.
  it("get_order_form_options is for the widget only", async () => {
    const tool = (await listTools()).find((t) => t.name === "get_order_form_options");
    expect(tool?._meta?.ui?.visibility).toEqual(["app"]);
  });

  it("every widget address a tool points at is a resource the server serves", async () => {
    const served = new Set((Object.keys(WIDGET_BUNDLES) as WidgetName[]).map(widgetUri));
    for (const tool of await listTools()) {
      const uri = tool._meta?.ui?.resourceUri;
      if (uri) expect(served.has(uri), `${tool.name} -> ${uri}`).toBe(true);
    }
  });

  // Hosts cap tool results (about 150,000 characters in Claude) and swap in a
  // placeholder past that, which a widget can't draw. The biggest page must
  // stay far below, and must match the schema the widget's types come from.
  it("list_orders' largest page is small and matches the widget's schema", async () => {
    const reply = await rpc(alice.accessToken, "tools/call", { name: "list_orders", arguments: { limit: 50 } }, "list_orders");
    expect(reply.error).toBeUndefined();
    const result = reply.result as { isError?: boolean; structuredContent?: unknown };
    expect(result.isError).toBeFalsy();
    const page = ordersPage.parse(result.structuredContent);
    expect(page.orders.length).toBe(50);
    expect(JSON.stringify(reply.result).length).toBeLessThan(30_000);
  });

  it("get_sales_summary's largest answer is small and matches the chart's schema", async () => {
    for (const group_by of ["month", "product", "customer"]) {
      const reply = await rpc(alice.accessToken, "tools/call", { name: "get_sales_summary", arguments: { group_by, limit: 24 } }, "get_sales_summary");
      const summary = salesSummary.parse((reply.result as { structuredContent?: unknown }).structuredContent);
      expect(summary.rows.length).toBeGreaterThan(0);
      expect(JSON.stringify(reply.result).length).toBeLessThan(30_000);
    }
  });
});

async function callTool(name: string, args: Record<string, unknown>) {
  const reply = await rpc(alice.accessToken, "tools/call", { name, arguments: args }, name);
  expect(reply.error).toBeUndefined();
  return reply.result as { isError?: boolean; content: { text: string }[]; structuredContent?: unknown };
}

describe("the order form's tools", () => {
  it("open_order_form passes the pre-fill to the form and saves nothing", async () => {
    const before = ordersPage.parse((await callTool("list_orders", {})).structuredContent).total_matching;
    const result = await callTool("open_order_form", {
      customer: "Lahore Mart",
      order_number: "FORM-1",
      lines: [{ product: "Sugar 1kg", quantity: 3 }],
    });
    const start = orderFormStart.parse(result.structuredContent);
    expect(start).toMatchObject({ customer: "Lahore Mart", order_number: "FORM-1", lines: [{ product: "Sugar 1kg", quantity: 3 }] });
    expect(start.order_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(result.content[0]?.text).toMatch(/Nothing is saved/);
    const after = ordersPage.parse((await callTool("list_orders", {})).structuredContent).total_matching;
    expect(after).toBe(before);
  });

  it("get_order_form_options lists the company's customers and products, and search narrows them", async () => {
    const all = orderFormOptions.parse((await callTool("get_order_form_options", {})).structuredContent);
    expect(all.customers.length).toBeGreaterThan(0);
    expect(all.products.length).toBeGreaterThan(0);
    expect(all.customers.length).toBeLessThanOrEqual(200);
    expect(all.products.find((p) => p.name === "Sugar 1kg")?.list_price).toBeGreaterThan(0);

    const sugar = orderFormOptions.parse((await callTool("get_order_form_options", { search: "sugar" })).structuredContent);
    expect(sugar.products.map((p) => p.name)).toContain("Sugar 1kg");
    expect(sugar.products.every((p) => /sugar/i.test(p.name) || /sugar/i.test(p.category))).toBe(true);
    // "50%" is plain text, not a wildcard: it matches nothing here.
    const literal = orderFormOptions.parse((await callTool("get_order_form_options", { search: "50%" })).structuredContent);
    expect(literal.products_total).toBe(0);
  });

  it("the form's Create order call (create_order with the email the form sends) saves the order", async () => {
    const options = orderFormOptions.parse((await callTool("get_order_form_options", { search: "lahore" })).structuredContent);
    const customer = options.customers[0]!;
    const result = await callTool("create_order", {
      order_number: "FORM-2",
      customer: customer.email,
      lines: [{ product: "Sugar 1kg", quantity: 2 }],
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ order_number: "FORM-2", customer: customer.name });
  });
});

describe("widget resources", () => {
  it("lists every built widget under a ui:// address that carries its hash", async () => {
    const reply = await rpc(alice.accessToken, "resources/list", {});
    expect(reply.error).toBeUndefined();
    const resources = (reply.result?.resources ?? []) as { uri: string; mimeType?: string }[];
    for (const name of names) {
      const uri = widgetUri(name);
      expect(uri).toMatch(new RegExp(`^ui://stockroom/${name}-[0-9a-f]{8}\\.html$`));
      expect(resources.find((r) => r.uri === uri)?.mimeType).toBe(MCP_APP_TYPE);
    }
  });

  it("serves each widget as one self-contained MCP Apps HTML file", async () => {
    for (const name of names) {
      const uri = widgetUri(name);
      const reply = await rpc(alice.accessToken, "resources/read", { uri }, uri);
      expect(reply.error).toBeUndefined();
      const [content] = (reply.result?.contents ?? []) as { uri: string; mimeType: string; text: string }[];
      expect(content?.uri).toBe(uri);
      expect(content?.mimeType).toBe(MCP_APP_TYPE);

      const html = content?.text ?? "";
      expect(html).toMatch(/^<!doctype html>/i);
      // The script and styles are inlined: the iframe blocks anything else.
      expect(html).toMatch(/<script type="module"[^>]*>/);
      expect(html).not.toMatch(/<script[^>]+\bsrc=/i);
      expect(html).not.toMatch(/<link[^>]+rel=["']?stylesheet/i);
      expect(html).not.toMatch(/\b(?:src|href)=["']?(?:https?:)?\/\//i);
    }
  });

  it("refuses a ui:// address that isn't one of ours", async () => {
    const reply = await rpc(alice.accessToken, "resources/read", { uri: "ui://stockroom/not-a-widget.html" }, "ui://stockroom/not-a-widget.html");
    expect(reply.error).toBeDefined();
  });
});

// The TaskStatus widget (step 14): it reads generate_sales_report's answer
// (without Tasks) to find the report, polls get_report_status, then draws the
// built report's summary, sales by month included.
describe("the TaskStatus widget's tools", () => {
  it("generate_sales_report (no Tasks) names the report, and get_report_status follows it to a summary with every month", async () => {
    const year = await withOwnerDb(
      async (db) => (await db.query<{ y: number }>("SELECT extract(year FROM order_date)::int AS y FROM orders WHERE org_id = $1 GROUP BY 1 ORDER BY count(*) DESC LIMIT 1", [alice.orgId])).rows[0]?.y,
      { tenant: alice.orgId },
    );
    const started = startedReportPayload.parse((await callTool("generate_sales_report", { year })).structuredContent);
    expect(started).toMatchObject({ year, last_year: null, status: "running" });

    for (let i = 0; i < 120; i++) {
      const result = await callTool("get_report_status", { report_id: started.report_id });
      const status = reportStatusPayload.parse(result.structuredContent);
      if (status.status !== "running") {
        expect(status.status).toBe("awaiting_approval");
        expect(status.summary?.months).toHaveLength(12);
        expect(status.summary?.months[0]?.month).toBe(`${year}-01`);
        // Small enough for any host's tool-result limit, even polled every few seconds.
        expect(JSON.stringify(result).length).toBeLessThan(10_000);
        return;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error("The report was still running after two minutes.");
  });

  it("a report of more than a year, without task confirmation, gives the widget the size to confirm and starts nothing", async () => {
    const result = await callTool("generate_sales_report", { year: 2019, last_year: 2020 });
    expect(confirmSizePayload.parse(result.structuredContent)).toEqual({ kind: "confirm_size", year: 2019, last_year: 2020, months: 24, orders: 0, pages: 1 });
    expect(result.content[0]?.text).toMatch(/Not started yet/);
  });
});
