import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/tenant";
import { salesReportSchema } from "../reports/report";
import { type RunState, runIsOver, runState, sendApproval } from "../reports/runs";
import { startReport } from "../reports/start";
import { type ReportStatusRow, reportStatus } from "../sales/reports";
import { getTenant } from "../tenant/context";
import { reportStatusPayload } from "../widgets/payloads";
import { widgetUri } from "../widgets/resources";
import { adminOnly, safeErrorSummary, toolError, withStorage } from "./errors";
import { withWriteLimit } from "./write-limit";

/**
 * start_sales_report and get_report_status (step 13): the tools that drive
 * the generate_sales_report Workflow (src/reports/workflow.ts, WORKFLOWS.md).
 *
 * start_sales_report does only the quick part: write the report's row and ask
 * Cloudflare to start a run, then answer with the run ID. Building the report
 * takes many steps and can outlive any tool call, so the model checks on it
 * with get_report_status instead of waiting.
 *
 * Tenancy: the company and user come from the verified token (getTenant),
 * never from an argument. The Workflow gets the step 7 tenant envelope as its
 * params, and every one of its steps re-checks the starter and queries
 * through forTenant (the tenant router and row-level security). The status
 * tool finds the report in the caller's company first and only then asks
 * Cloudflare about the run, so another company's run ID gets "not found"
 * and is never passed to the Workflow binding.
 */

const reportIdInput = z.uuid("report_id must be the report_id start_sales_report returned.");

const startInput = z.strictObject({
  year: z
    .int("year must be a whole year, for example 2026.")
    .min(2000, "There are no sales before 2000.")
    .max(2100, "year must be 2100 or earlier.")
    .describe("The calendar year to report on, January to December, for example 2026. The current year gives the year so far."),
});

const startOutput = z.object({
  report_id: z.uuid().describe("The run ID. Pass it to get_report_status."),
  year: z.number().int(),
  status: z.literal("running"),
});

const statusInput = z.strictObject({
  report_id: reportIdInput.optional().describe("The report_id start_sales_report returned. Leave it out for the signed-in user's most recent report."),
});

// Shared with tasks/get and the TaskStatus widget (src/widgets/payloads.ts).
const statusOutput = reportStatusPayload;

type Status = z.infer<typeof statusOutput>;

const approveInput = z.strictObject({
  report_id: reportIdInput.describe("The report_id of a built report that is awaiting approval (from start_sales_report or get_report_status)."),
});

const approveOutput = z.object({
  report_id: z.uuid(),
  status: z.literal("approval_sent"),
});

export function registerSalesReportTools(server: McpServer): void {
  registerApproveReport(server);

  server.registerTool(
    "start_sales_report",
    {
      title: "Start a year-end sales report",
      description:
        "Start building a sales report for one calendar year of the signed-in user's company: total sales, orders and units, " +
        "sales by month, and the top products and customers. It runs in the background and returns a report_id straight away; " +
        "building takes from a few seconds to a few minutes. Then call get_report_status with that report_id to follow it, and " +
        "don't call this tool again for the same year while one is running (it will refuse). A finished report waits for a " +
        "company admin to approve it before it is published.",
      inputSchema: startInput,
      outputSchema: startOutput,
      // It writes a report row and starts a run, so not read-only. It adds and
      // never changes or deletes existing data, so not destructive. A second
      // call (once the first has finished) starts a second report, so not
      // idempotent. Everything happens inside Stockroom.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    withWriteLimit(async ({ year }, ctx) => {
      // The checks, the row and the run live in src/reports/start.ts, shared
      // with generate_sales_report (step 14).
      const started = await startReport(ctx, year);
      if (!started.ok) return started.error;
      const result = { report_id: started.reportId, year, status: "running" as const };
      return {
        content: [{ type: "text", text: `The ${year} sales report is being built (report_id ${started.reportId}). Check on it with get_report_status.` }],
        structuredContent: result,
      };
    }),
  );

  // Step 14: registerAppTool, so hosts with MCP Apps show the TaskStatus widget.
  registerAppTool(
    server,
    "get_report_status",
    {
      title: "Get sales report status",
      description:
        "Report how a year-end sales report is doing: its status, the step it is on, pages read so far, any error with what to " +
        "do next, and, once it is built, a short summary (totals, best month, top three products and customers). Pass the " +
        "report_id start_sales_report returned, or leave it out for the signed-in user's most recent report. Only reports of " +
        "the user's own company can be seen. If it is still running, tell the user and offer to check again in a little while " +
        "rather than calling it in a loop. It only reads.",
      inputSchema: statusInput,
      outputSchema: statusOutput,
      // Reads only (Neon and the run's status), the same answer for the same
      // state, and nothing outside Stockroom.
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      // The TaskStatus widget (step 14) draws the answer, and keeps asking
      // this tool itself while the report is still being built.
      _meta: { ui: { resourceUri: widgetUri("task-status") } },
    },
    async ({ report_id }, ctx) => {
      const { userId } = getTenant(ctx);
      // 1. The report, in the caller's company only. Nothing else is asked
      //    until this finds it.
      const read = await withStorage("read the report", () =>
        forTenant(ctx, (db, { orgId }) => reportStatus(db, orgId, userId, report_id ?? null), { readOnly: true }),
      );
      if (!read.ok) return read.error;
      const row = read.value;
      if (!row) {
        return toolError(
          report_id
            ? `No report ${report_id} in your company. Check the ID, or leave report_id out for your most recent report.`
            : "You haven't started a sales report in this company yet. Use start_sales_report to start one.",
        );
      }

      // 2. The answer, with the run's own status checked for a report that
      //    should still be moving (shared with tasks/get, src/tasks/report-task.ts).
      return reportStatusResult(row, userId, row.status === "running" ? await runState(row.report_id) : null);
    },
  );
}

/**
 * approve_report (step 13, prompt 5): an admin approves a built report, which
 * lets its run go on to the publish step. Registered with the other two tools.
 */
function registerApproveReport(server: McpServer): void {
  server.registerTool(
    "approve_report",
    {
      title: "Approve a sales report for publishing",
      description:
        "Approve one of the company's year-end sales reports that is built and awaiting approval, so it is published. Admins " +
        "only. Show the user the report's summary from get_report_status and get their clear go-ahead before calling. Publishing " +
        "happens a few seconds later, after the server checks again that the approver is still an admin and the person who " +
        "started the report is still a member; then call get_report_status to confirm it was published or see why it was refused.",
      inputSchema: approveInput,
      outputSchema: approveOutput,
      // It changes a report's state, so not read-only. Publishing removes or
      // overwrites nothing, so not destructive. Approving the same report
      // twice has the same effect as once (the run publishes it once), so
      // idempotent. Everything happens inside Stockroom.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    withWriteLimit(async ({ report_id }, ctx) => {
      const tenant = getTenant(ctx);
      // The role from step 4, read from the database for THIS request (protectMcp).
      const forbidden = adminOnly(tenant.role, "approve_report", "Ask one of your company's admins to approve the report.");
      if (forbidden) return forbidden;

      // 1. The report, in the caller's company only, before the run is touched.
      const read = await withStorage("read the report", () =>
        forTenant(ctx, (db, { orgId }) => reportStatus(db, orgId, tenant.userId, report_id), { readOnly: true }),
      );
      if (!read.ok) return read.error;
      const row = read.value;
      if (!row) return toolError(`No report ${report_id} in your company. Check the ID with get_report_status.`);
      if (row.status !== "awaiting_approval") {
        const why: Record<string, string> = {
          running: "is still being built; approve it once get_report_status says it is awaiting approval",
          needs_confirmation: "is waiting for the person who started it to confirm its size",
          cancelled: `was cancelled: ${row.reason ?? "no reason recorded"}`,
          published: "is already published",
          refused: `was refused: ${row.reason ?? "no reason recorded"}`,
          expired: "expired before anyone approved it; start a new report",
          failed: `failed: ${row.reason ?? "no reason recorded"}`,
        };
        return toolError(`Report ${report_id} ${why[row.status] ?? `is ${row.status}`}, so there is nothing to approve.`);
      }

      // 2. Send the event. Its payload says who approved, from the verified
      //    token; the publish step re-checks that person's role itself.
      try {
        await sendApproval(report_id, { approverId: tenant.userId, requestId: tenant.requestId });
      } catch (error) {
        console.error(JSON.stringify({ event: "report_approval_failed", orgId: tenant.orgId, reportId: report_id, requestId: tenant.requestId, ...safeErrorSummary(error) }));
        return toolError("The approval could not be delivered just now. Check get_report_status, and try again in a minute if the report is still awaiting approval.");
      }

      console.log(JSON.stringify({ event: "report_approval_sent", orgId: tenant.orgId, reportId: report_id, requestId: tenant.requestId }));
      return {
        content: [{ type: "text", text: `Approval sent for report ${report_id}. It will be published in a few seconds if you and its starter still have the right; check with get_report_status.` }],
        structuredContent: { report_id, status: "approval_sent" as const },
      };
    }),
  );
}

/**
 * get_report_status's answer for one report row: the row as it is, except a
 * row still "running" whose run Cloudflare says has stopped (errored or
 * terminated) is shown as failed, with safe words. Exported for tasks/get
 * (src/tasks/report-task.ts), whose completed task carries this same result.
 */
export function reportStatusResult(row: ReportStatusRow, userId: string, state: RunState | null): { content: { type: "text"; text: string }[]; structuredContent: Status } {
  let status = row.status;
  let error = row.reason;
  if (row.status === "running" && state && runIsOver(state)) {
    status = "failed";
    error = state.error ?? "The run stopped without finishing.";
  }
  const result: Status = {
    report_id: row.report_id,
    year: row.year,
    last_year: row.last_year,
    status,
    finished: status !== "running" && status !== "needs_confirmation",
    planned_orders: row.planned_orders,
    current_step: row.current_step,
    pages_done: row.pages_done,
    pages_total: row.pages_total,
    error: error && status === "failed" && !/start a new report/i.test(error) ? `${error} Start a new report with start_sales_report.` : error,
    started_by_you: row.started_by === userId,
    started_at: row.created_at,
    updated_at: row.updated_at,
    summary: summarise(row),
  };
  return { content: [{ type: "text", text: text(result) }], structuredContent: result };
}

/** The report's headline numbers, or null if it isn't built (or doesn't parse). */
function summarise(row: ReportStatusRow): Status["summary"] {
  const parsed = salesReportSchema.safeParse(row.report);
  if (!parsed.success) return null;
  const r = parsed.data;
  return {
    total_sales: r.total_sales,
    total_orders: r.total_orders,
    total_units: r.total_units,
    best_month: r.best_month,
    months: r.months,
    top_products: r.top_products.slice(0, 3).map((p) => ({ product: p.product, sales: p.sales })),
    top_customers: r.top_customers.slice(0, 3).map((c) => ({ customer: c.customer, sales: c.sales })),
  };
}

/** A short text answer for clients that don't read structuredContent. */
function text(s: Status): string {
  const head = `Sales report ${s.report_id} (${s.last_year === null ? s.year : `${s.year} to ${s.last_year}`}): `;
  switch (s.status) {
    case "needs_confirmation":
      return `${head}waiting for its starter to confirm the size (${s.planned_orders ?? "?"} orders) before it is built.`;
    case "running": {
      const pages = s.pages_total === null ? "" : ` (${s.pages_done} of ${s.pages_total} pages read)`;
      return `${head}still being built, at step ${s.current_step}${pages}.`;
    }
    case "failed":
    case "refused":
    case "expired":
    case "cancelled":
      return `${head}${s.status}. ${s.error ?? ""}`.trim();
    default: {
      const sum = s.summary;
      const numbers = sum
        ? ` Total sales ${sum.total_sales} from ${sum.total_orders} orders; best month ${sum.best_month ?? "none"}; ` +
          `top products ${sum.top_products.map((p) => p.product).join(", ") || "none"}; top customers ${sum.top_customers.map((c) => c.customer).join(", ") || "none"}.`
        : "";
      return `${head}${s.status === "published" ? "published." : "built and waiting for an admin to approve it."}${numbers}`;
    }
  }
}
