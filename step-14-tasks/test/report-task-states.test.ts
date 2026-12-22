import { describe, expect, it } from "vitest";
import { buildReport } from "../src/reports/report";
import type { ReportStatusRow } from "../src/sales/reports";
import { toTask } from "../src/tasks/report-task";

/**
 * How a report's row maps to a task's state (step 14, src/tasks/report-task.ts
 * toTask), without a database or a Workflow: the ending states, which are slow
 * to reach for real.
 */

const now = new Date().toISOString();
const row = (over: Partial<ReportStatusRow>): ReportStatusRow => ({
  report_id: "3b4620f2-f43a-4160-85c9-0451c4c863a4",
  started_by: "starter",
  year: 2026,
  last_year: null,
  planned_orders: null,
  status: "running",
  current_step: "register",
  pages_done: 0,
  pages_total: null,
  report: null,
  reason: null,
  created_at: now,
  updated_at: now,
  published_at: null,
  ...over,
});
const built = buildReport(2026, { total_sales: "10.00", total_orders: 1, total_units: 2, months: [], top_products: [], top_customers: [] });

describe("toTask, for a report that ended", () => {
  it("a report that failed before it was built is a failed task, with the reason as its error", () => {
    const task = toTask(row({ status: "failed", current_step: "read-page-2", reason: "Reading orders failed after 3 tries." }), "starter", null);
    expect(task.status).toBe("failed");
    if (task.status !== "failed") return;
    expect(task.error.code).toBe(-32603);
    expect(task.error.message).toMatch(/Reading orders failed after 3 tries/);
    expect(task.statusMessage).toMatch(/Reading orders failed/);
  });

  it("a refused start (the starter was removed before the run) is a failed task too", () => {
    const task = toTask(row({ status: "refused", reason: "You are no longer a member of this company." }), "starter", null);
    expect(task.status).toBe("failed");
  });

  it("a report refused or expired after it was built stays completed: the task finished when it was saved", () => {
    for (const status of ["refused", "expired"] as const) {
      const task = toTask(row({ status, report: built, reason: "Nobody approved it in time." }), "starter", null);
      expect(task.status).toBe("completed");
      if (task.status !== "completed") return;
      expect((task.result.structuredContent as { status: string }).status).toBe(status);
    }
  });

  it("a running row whose run Cloudflare says errored is a failed task", () => {
    const task = toTask(row({ status: "running", current_step: "read-page-1" }), "starter", { status: "errored", error: "The run stopped." });
    expect(task.status).toBe("failed");
  });
});
