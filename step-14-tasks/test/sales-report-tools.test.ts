import { env, introspectWorkflowInstance } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import copyDemoCompany from "../db/seed/copy-demo-company.sql?raw";
import { rpc } from "./helpers/mcp";
import { type Connection, signUpAndConnect } from "./helpers/oauth";
import { withOwnerDb } from "./helpers/owner-db";

/**
 * start_sales_report and get_report_status (step 13, prompt 4), called as a
 * real MCP client would: start a report, follow it until it is built, and the
 * refusals around it (a year still running, a year in the future, a run that
 * died, another company's report).
 */

let ada: Connection; // admin of company A, with the demo sales data
let max: Connection; // a member of company A
let bob: Connection; // admin of company B
let year: number;

interface ToolReply {
  isError?: boolean;
  content: { text: string }[];
  structuredContent?: Record<string, unknown>;
}

async function call(c: Connection, name: string, args: Record<string, unknown>): Promise<ToolReply> {
  const reply = await rpc(c.accessToken, "tools/call", { name, arguments: args }, name);
  expect(reply.error, JSON.stringify(reply.error)).toBeUndefined();
  return reply.result as unknown as ToolReply;
}

/** Asks get_report_status until the report is no longer running (the run takes a few seconds against Neon). */
async function follow(c: Connection, reportId: string): Promise<Record<string, unknown>> {
  for (let i = 0; i < 120; i++) {
    const status = await call(c, "get_report_status", { report_id: reportId });
    expect(status.isError, JSON.stringify(status)).not.toBe(true);
    if (status.structuredContent?.status !== "running") return status.structuredContent ?? {};
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error("The report was still running after two minutes.");
}

/** Asks get_report_status until the report reaches one of these statuses. */
async function until(c: Connection, reportId: string, statuses: string[]): Promise<Record<string, unknown>> {
  for (let i = 0; i < 120; i++) {
    const status = (await call(c, "get_report_status", { report_id: reportId })).structuredContent ?? {};
    if (statuses.includes(status.status as string)) return status;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`The report did not reach ${statuses.join(" or ")} in two minutes.`);
}

/** A report row that says "running", as if a run were building it. */
async function runningRow(orgId: string, reportId: string, startedBy: string, y: number): Promise<void> {
  await withOwnerDb((db) => db.query("INSERT INTO sales_reports (org_id, report_id, started_by, year) VALUES ($1, $2, $3, $4)", [orgId, reportId, startedBy, y]), {
    tenant: orgId,
  });
}

beforeAll(async () => {
  ada = await signUpAndConnect();
  max = await signUpAndConnect({ join: { orgId: ada.orgId, role: "member" } });
  bob = await signUpAndConnect();
  await withOwnerDb(async (db) => {
    await db.query("BEGIN");
    await db.query("SELECT set_config('seed.target_org', $1, true)", [ada.orgId]);
    await db.query(copyDemoCompany);
    await db.query("COMMIT");
  });
  year = await withOwnerDb(
    async (db) =>
      (await db.query<{ y: number }>("SELECT extract(year FROM order_date)::int AS y FROM orders WHERE org_id = $1 GROUP BY 1 ORDER BY count(*) DESC LIMIT 1", [ada.orgId])).rows[0]?.y ?? 0,
    { tenant: ada.orgId },
  );
});

describe("start_sales_report and get_report_status", () => {
  it("starts a run at once, and the status tool follows it to a built report", async () => {
    const started = await call(max, "start_sales_report", { year });
    expect(started.isError, JSON.stringify(started)).not.toBe(true);
    const reportId = started.structuredContent?.report_id as string;
    expect(started.structuredContent).toEqual({ report_id: reportId, year, status: "running" });

    const done = await follow(max, reportId);
    expect(done.status).toBe("awaiting_approval");
    expect(done.finished).toBe(true);
    expect(done.started_by_you).toBe(true);
    expect(done.error).toBeNull();
    expect(done.pages_done).toBe(done.pages_total);
    const summary = done.summary as { total_orders: number; top_products: unknown[]; top_customers: unknown[]; best_month: string };
    const orders = await withOwnerDb(
      async (db) =>
        (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND extract(year FROM order_date) = $2", [ada.orgId, year])).rows[0]?.n,
      { tenant: ada.orgId },
    );
    expect(summary.total_orders).toBe(orders);
    expect(summary.top_products.length).toBeLessThanOrEqual(3);
    expect(summary.top_customers.length).toBeLessThanOrEqual(3);

    // With no ID: the caller's own latest report.
    const latest = await call(max, "get_report_status", {});
    expect(latest.structuredContent?.report_id).toBe(reportId);
    // Any member of the company can follow it by ID (an admin will approve it in prompt 5) ...
    const byAdmin = await call(ada, "get_report_status", { report_id: reportId });
    expect(byAdmin.structuredContent?.started_by_you).toBe(false);
    // ... and another company can't: the same answer as a made-up ID.
    const byOther = await call(bob, "get_report_status", { report_id: reportId });
    const madeUp = await call(bob, "get_report_status", { report_id: "00000000-0000-4000-8000-000000000000" });
    expect(byOther.isError).toBe(true);
    expect(byOther.content[0]?.text.replace(reportId, "ID")).toBe(madeUp.content[0]?.text.replace("00000000-0000-4000-8000-000000000000", "ID"));
  });

  it("publishes a report once an admin approves it with approve_report, and only an admin of the company may", async () => {
    const started = await call(max, "start_sales_report", { year });
    const reportId = started.structuredContent?.report_id as string;
    await until(max, reportId, ["awaiting_approval"]);

    // A member can't approve, even their own report.
    const byMember = await call(max, "approve_report", { report_id: reportId });
    expect(byMember.isError).toBe(true);
    expect(byMember.content[0]?.text).toContain("requires the admin role");
    // An admin of another company gets "not found", and nothing reaches the run.
    const byOther = await call(bob, "approve_report", { report_id: reportId });
    expect(byOther.isError).toBe(true);
    expect(byOther.content[0]?.text).toContain("No report");
    expect((await call(max, "get_report_status", { report_id: reportId })).structuredContent?.status).toBe("awaiting_approval");

    // The company's admin approves; the run wakes up, re-checks both people and publishes.
    const approved = await call(ada, "approve_report", { report_id: reportId });
    expect(approved.isError, JSON.stringify(approved)).not.toBe(true);
    expect(approved.structuredContent).toEqual({ report_id: reportId, status: "approval_sent" });
    const done = await until(max, reportId, ["published", "refused", "failed"]);
    expect(done.status).toBe("published");

    // Approving again: nothing left to approve.
    const again = await call(ada, "approve_report", { report_id: reportId });
    expect(again.isError).toBe(true);
    expect(again.content[0]?.text).toContain("already published");
  });

  it("refuses a second report for a year that is still being built", async () => {
    const busy = crypto.randomUUID();
    await runningRow(ada.orgId, busy, ada.userId, 2003);
    const again = await call(max, "start_sales_report", { year: 2003 });
    expect(again.isError).toBe(true);
    expect(again.content[0]?.text).toContain(busy);
  });

  it("clears a 'running' report whose run already died, then starts a new one", async () => {
    // A run that errors at once: its params are not valid, so it refuses before any step.
    const dead = crypto.randomUUID();
    await using instance = await introspectWorkflowInstance(env.SALES_REPORT, dead);
    await env.SALES_REPORT.create({ id: dead, params: { not: "valid" } });
    await instance.waitForStatus("errored");
    await runningRow(ada.orgId, dead, ada.userId, 2004);

    // The status tool already tells the truth about it ...
    const status = await call(ada, "get_report_status", { report_id: dead });
    expect(status.structuredContent?.status).toBe("failed");
    expect(status.structuredContent?.error).toMatch(/not valid.*Start a new report/);

    // ... and starting the year again clears it instead of refusing.
    const started = await call(ada, "start_sales_report", { year: 2004 });
    expect(started.isError, JSON.stringify(started)).not.toBe(true);
    const old = await withOwnerDb(
      async (db) => (await db.query<{ status: string }>("SELECT status FROM sales_reports WHERE org_id = $1 AND report_id = $2", [ada.orgId, dead])).rows[0]?.status,
      { tenant: ada.orgId },
    );
    expect(old).toBe("failed");
    await follow(ada, started.structuredContent?.report_id as string);
  });

  it("refuses a year that hasn't started", async () => {
    const next = new Date().getUTCFullYear() + 1;
    const reply = await call(ada, "start_sales_report", { year: next });
    expect(reply.isError).toBe(true);
    expect(reply.content[0]?.text).toContain("hasn't started yet");
  });

  it("says so when the user has no report yet", async () => {
    const reply = await call(bob, "get_report_status", {});
    expect(reply.isError).toBe(true);
    expect(reply.content[0]?.text).toContain("start_sales_report");
  });
});
