import { env, introspectWorkflowInstance } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import copyDemoCompany from "../db/seed/copy-demo-company.sql?raw";
import type { ReportParams, SalesReport } from "../src/reports/report";
import { computeTotals, planPages, readPage, registerReport } from "../src/sales/reports";
import { type Connection, signUpAndConnect } from "./helpers/oauth";
import { withOwnerDb } from "./helpers/owner-db";

/**
 * The generate_sales_report Workflow (step 13, prompt 3). The tests start real
 * instances through the SALES_REPORT binding, as start_sales_report will, and
 * watch them with Cloudflare's Workflow introspection: a full run, a page that
 * fails and is retried, a starter removed before the run, and a year with no
 * sales. The page SQL is also run directly, in small pages and twice over, to
 * show the pages add up and a repeated page adds nothing.
 */

let ada: Connection; // admin of company A, with the demo sales data
let cal: Connection; // a member of A, removed before their report runs
let bea: Connection; // an admin of A who approves, then is demoted
let dan: Connection; // a member of A who starts a report, then is removed before it is published
let busiestYear: number;

/** The year's totals straight from the orders, to compare the report with. */
interface Truth {
  orders: number;
  sales: string;
  units: number;
}

async function truth(orgId: string, year: number): Promise<Truth> {
  return withOwnerDb(
    async (db) => {
      const { rows } = await db.query<Truth>(
        `SELECT count(DISTINCT o.order_id)::int AS orders,
                COALESCE(sum(i.quantity * i.unit_price), 0)::numeric(14, 2)::text AS sales,
                COALESCE(sum(i.quantity), 0)::int AS units
         FROM orders o LEFT JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
         WHERE o.org_id = $1 AND o.order_date >= make_date($2, 1, 1) AND o.order_date < make_date($2 + 1, 1, 1)`,
        [orgId, year],
      );
      return rows[0] as Truth;
    },
    { tenant: orgId },
  );
}

async function reportRow(orgId: string, reportId: string) {
  return withOwnerDb(
    async (db) => {
      const { rows } = await db.query<{ status: string; current_step: string; pages_done: number; pages_total: number | null; report: SalesReport | null; reason: string | null; parts: number }>(
        `SELECT status, current_step, pages_done, pages_total, report, reason,
                (SELECT count(*)::int FROM sales_report_parts p WHERE p.org_id = r.org_id AND p.report_id = r.report_id) AS parts
         FROM sales_reports r WHERE org_id = $1 AND report_id = $2`,
        [orgId, reportId],
      );
      return rows[0];
    },
    { tenant: orgId },
  );
}

function params(c: Connection, year: number): ReportParams {
  return { v: 1, tenant: { orgId: c.orgId, userId: c.userId, requestId: crypto.randomUUID() }, reportId: crypto.randomUUID(), year };
}

beforeAll(async () => {
  ada = await signUpAndConnect();
  cal = await signUpAndConnect({ join: { orgId: ada.orgId, role: "member" } });
  bea = await signUpAndConnect({ join: { orgId: ada.orgId, role: "admin" } });
  dan = await signUpAndConnect({ join: { orgId: ada.orgId, role: "member" } });
  await withOwnerDb(async (db) => {
    await db.query("BEGIN");
    await db.query("SELECT set_config('seed.target_org', $1, true)", [ada.orgId]);
    await db.query(copyDemoCompany);
    await db.query("COMMIT");
  });
  busiestYear = await withOwnerDb(
    async (db) =>
      (await db.query<{ y: number }>("SELECT extract(year FROM order_date)::int AS y FROM orders WHERE org_id = $1 GROUP BY 1 ORDER BY count(*) DESC LIMIT 1", [ada.orgId])).rows[0]?.y ?? 0,
    { tenant: ada.orgId },
  );
  expect(busiestYear, "the demo data should have orders").toBeGreaterThan(2000);
});

describe("generate_sales_report", () => {
  it("reads the year, saves the report and waits for approval", async () => {
    const p = params(ada, busiestYear);
    await using instance = await introspectWorkflowInstance(env.SALES_REPORT, p.reportId);
    await env.SALES_REPORT.create({ id: p.reportId, params: p });
    // Built and saved: the run now waits for the approval event, hibernated.
    await instance.waitForStepResult({ name: "save-report" });

    const expected = await truth(ada.orgId, busiestYear);
    const row = await reportRow(ada.orgId, p.reportId);
    expect(row?.status).toBe("awaiting_approval");
    expect(row?.current_step).toBe("wait-for-approval");
    expect(row?.pages_done).toBe(row?.pages_total);
    // The scratch parts are gone once the report is saved.
    expect(row?.parts).toBe(0);

    const report = row?.report as SalesReport;
    expect(report.total_orders).toBe(expected.orders);
    expect(report.total_sales).toBe(expected.sales);
    expect(report.total_units).toBe(expected.units);
    expect(report.months).toHaveLength(12);
    expect(report.months.reduce((n, m) => n + m.orders, 0)).toBe(expected.orders);
    expect(report.top_products.length).toBeGreaterThan(0);
    expect(report.top_products.length).toBeLessThanOrEqual(10);
    expect(report.top_customers.length).toBeGreaterThan(0);
    expect(report.best_month).toMatch(new RegExp(`^${busiestYear}-\\d{2}$`));
  });

  it("retries a page that fails and still counts every order once", async () => {
    const p = params(ada, busiestYear);
    await using instance = await introspectWorkflowInstance(env.SALES_REPORT, p.reportId);
    await instance.modify(async (m) => {
      await m.disableRetryDelays();
      // The first two attempts of page 1 fail, as a Neon blip would; the third runs for real.
      await m.mockStepError({ name: "read-page-1" }, new Error("Connection terminated unexpectedly"), 2);
    });
    await env.SALES_REPORT.create({ id: p.reportId, params: p });
    await instance.waitForStepResult({ name: "save-report" });

    const expected = await truth(ada.orgId, busiestYear);
    const report = (await reportRow(ada.orgId, p.reportId))?.report as SalesReport;
    expect(report.total_orders).toBe(expected.orders);
    expect(report.total_sales).toBe(expected.sales);
  });

  it("stops when the starter is no longer a member, and says why", async () => {
    await env.DB.prepare('DELETE FROM member WHERE "userId" = ? AND "organizationId" = ?').bind(cal.userId, ada.orgId).run();
    const p = params(cal, busiestYear);
    await using instance = await introspectWorkflowInstance(env.SALES_REPORT, p.reportId);
    await env.SALES_REPORT.create({ id: p.reportId, params: p });
    await instance.waitForStatus("errored");

    expect((await instance.getError()).message).toMatch(/no longer a member/);
    // Nothing was read: the first step refused before it wrote the row.
    expect(await reportRow(ada.orgId, p.reportId)).toBeUndefined();
  });

  it("refuses a report ID already used by someone else, and records the refusal in words", async () => {
    const p = params(ada, busiestYear);
    // The ID is taken by another user's report in the same company.
    await withOwnerDb((db) => db.query("INSERT INTO sales_reports (org_id, report_id, started_by, year) VALUES ($1, $2, 'someone-else', $3)", [ada.orgId, p.reportId, busiestYear]), {
      tenant: ada.orgId,
    });
    await using instance = await introspectWorkflowInstance(env.SALES_REPORT, p.reportId);
    await env.SALES_REPORT.create({ id: p.reportId, params: p });
    await instance.waitForStatus("errored");

    const row = await reportRow(ada.orgId, p.reportId);
    expect(row?.status).toBe("failed");
    expect(row?.current_step).toBe("register");
    expect(row?.reason).toBe("This report ID belongs to a different report.");
  });

  it("marks the report failed, with the step, when a page keeps failing", async () => {
    const p = params(ada, busiestYear);
    await using instance = await introspectWorkflowInstance(env.SALES_REPORT, p.reportId);
    await instance.modify(async (m) => {
      await m.disableRetryDelays();
      await m.mockStepError({ name: "read-page-1" }, new Error("Connection terminated unexpectedly"));
    });
    await env.SALES_REPORT.create({ id: p.reportId, params: p });
    await instance.waitForStatus("errored");

    const row = await reportRow(ada.orgId, p.reportId);
    expect(row?.status).toBe("failed");
    expect(row?.current_step).toBe("read-page-1");
    expect(row?.reason).toMatch(/read-page-1/);
    // The database error itself never reaches the user.
    expect(row?.reason).not.toMatch(/Connection terminated/);
  });

  it("builds an empty report for a year with no sales", async () => {
    const p = params(ada, 2001);
    await using instance = await introspectWorkflowInstance(env.SALES_REPORT, p.reportId);
    await env.SALES_REPORT.create({ id: p.reportId, params: p });
    await instance.waitForStepResult({ name: "save-report" });

    const report = (await reportRow(ada.orgId, p.reportId))?.report as SalesReport;
    expect(report.total_orders).toBe(0);
    expect(report.total_sales).toBe("0");
    expect(report.months.every((m) => m.orders === 0 && m.sales === "0.00")).toBe(true);
    expect(report.best_month).toBeNull();
    expect(report.top_products).toEqual([]);
  });
});

/** Starts a report and waits until it is built and waiting for approval. */
async function builtReport(c: Connection) {
  const p = params(c, busiestYear);
  const instance = await introspectWorkflowInstance(env.SALES_REPORT, p.reportId);
  await env.SALES_REPORT.create({ id: p.reportId, params: p });
  await instance.waitForStepResult({ name: "save-report" });
  return { p, instance };
}

/** The approval event as approve_report sends it. */
const approval = (approver: Connection) => ({ type: "report-approved", payload: { approverId: approver.userId, requestId: crypto.randomUUID() } });

const setRole = (c: Connection, role: string) =>
  env.DB.prepare('UPDATE member SET role = ? WHERE "userId" = ? AND "organizationId" = ?').bind(role, c.userId, ada.orgId).run();

describe("waiting for approval, then publishing", () => {
  it("publishes once an admin's approval arrives", async () => {
    const { p, instance } = await builtReport(ada);
    try {
      await instance.modify(async (m) => {
        await m.mockEvent(approval(bea));
      });
      await instance.waitForStatus("complete");
      const output = (await instance.getOutput()) as { status: string };
      expect(output.status).toBe("published");
      const row = await reportRow(ada.orgId, p.reportId);
      expect(row?.status).toBe("published");
      expect(row?.current_step).toBe("publish");
    } finally {
      await instance.dispose();
    }
  });

  it("refuses to publish when the approver was demoted after approving", async () => {
    const { p, instance } = await builtReport(ada);
    try {
      // bea approved while she was an admin; she is demoted before the
      // publish step runs. The approval event is already on its way.
      await setRole(bea, "member");
      await instance.modify(async (m) => {
        await m.mockEvent(approval(bea));
      });
      await instance.waitForStatus("complete");
      expect(((await instance.getOutput()) as { status: string }).status).toBe("refused");
      const row = await reportRow(ada.orgId, p.reportId);
      expect(row?.status).toBe("refused");
      expect(row?.reason).toMatch(/no longer an admin/);
    } finally {
      await setRole(bea, "admin");
      await instance.dispose();
    }
  });

  it("refuses to publish when the starter was removed while it waited", async () => {
    const { p, instance } = await builtReport(dan);
    try {
      await env.DB.prepare('DELETE FROM member WHERE "userId" = ? AND "organizationId" = ?').bind(dan.userId, ada.orgId).run();
      await instance.modify(async (m) => {
        await m.mockEvent(approval(ada));
      });
      await instance.waitForStatus("complete");
      const row = await reportRow(ada.orgId, p.reportId);
      expect(row?.status).toBe("refused");
      expect(row?.reason).toMatch(/asked for this report is no longer a member/);
    } finally {
      await instance.dispose();
    }
  });

  it("expires when nobody approves in time", async () => {
    // The timeout is set up before the run starts, so the wait ends the moment it begins.
    const p = params(ada, busiestYear);
    const instance = await introspectWorkflowInstance(env.SALES_REPORT, p.reportId);
    try {
      await instance.modify(async (m) => {
        await m.forceEventTimeout({ name: "wait-for-approval" });
      });
      await env.SALES_REPORT.create({ id: p.reportId, params: p });
      await instance.waitForStatus("complete");
      expect(((await instance.getOutput()) as { status: string }).status).toBe("expired");
      const row = await reportRow(ada.orgId, p.reportId);
      expect(row?.status).toBe("expired");
      expect(row?.reason).toMatch(/Nobody approved this report within 7 days/);
    } finally {
      await instance.dispose();
    }
  });
});

describe("the page SQL", () => {
  it("adds up to the year's totals in small pages, and a repeated page adds nothing", async () => {
    const reportId = crypto.randomUUID();
    const expected = await truth(ada.orgId, busiestYear);
    const totals = await withOwnerDb(
      async (db) => {
        await registerReport(db, ada.orgId, reportId, ada.userId, busiestYear);
        const { orders, maxOrderId } = await planPages(db, ada.orgId, busiestYear);
        expect(orders).toBe(expected.orders);
        // Pages of 7, so the demo year takes many pages; every page is read twice.
        let after = "0";
        let pages = 0;
        for (let pageNo = 1; pageNo <= 50; pageNo++) {
          const page = { reportId, year: busiestYear, pageNo, afterOrderId: after, maxOrderId };
          const first = await readPage(db, ada.orgId, page, 7);
          const again = await readPage(db, ada.orgId, page, 7);
          expect(again).toEqual(first);
          if (first.orders === 0 || first.lastOrderId === null) break;
          after = first.lastOrderId;
          pages++;
        }
        expect(pages).toBe(Math.ceil(expected.orders / 7));
        return computeTotals(db, ada.orgId, reportId);
      },
      { tenant: ada.orgId },
    );
    expect(totals.total_orders).toBe(expected.orders);
    expect(totals.total_sales).toBe(expected.sales);
    expect(totals.total_units).toBe(expected.units);
  });
});
