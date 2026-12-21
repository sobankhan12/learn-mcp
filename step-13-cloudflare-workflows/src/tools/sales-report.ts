import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/tenant";
import { salesReportSchema } from "../reports/report";
import { runIsOver, runState, sendApproval, startReportRun } from "../reports/runs";
import { findRunningReport, insertReport, markFailed, type ReportStatusRow, reportStatus } from "../sales/reports";
import { getTenant } from "../tenant/context";
import { tenantEnvelope } from "../tenant/keys";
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

const summaryShape = z.object({
  total_sales: z.string().describe("Total sales for the year, in the company's currency."),
  total_orders: z.number().int(),
  total_units: z.number().int(),
  best_month: z.string().nullable().describe("The month (YYYY-MM) with the highest sales, or null if there were none."),
  top_products: z.array(z.object({ product: z.string(), sales: z.string() })).describe("The three best-selling products."),
  top_customers: z.array(z.object({ customer: z.string(), sales: z.string() })).describe("The three biggest customers."),
});

const statusInput = z.strictObject({
  report_id: reportIdInput.optional().describe("The report_id start_sales_report returned. Leave it out for the signed-in user's most recent report."),
});

const statusOutput = z.object({
  report_id: z.uuid(),
  year: z.number().int(),
  status: z
    .enum(["running", "awaiting_approval", "published", "refused", "expired", "failed"])
    .describe(
      "running: still being built; awaiting_approval: built and saved, waiting for an admin to approve it; published: approved; " +
        "refused: not published because the approver or starter lost the right; expired: nobody approved it in time; failed: see error.",
    ),
  finished: z.boolean().describe("True when the report will not change any more without someone acting on it."),
  current_step: z.string().describe("The step the run is on, or the last one it finished: register, plan-pages, read-page-N, compute-totals, save-report."),
  pages_done: z.number().int(),
  pages_total: z.number().int().nullable().describe("Pages of up to 200 orders to read; null until the run has counted them."),
  error: z.string().nullable().describe("Why the report failed or was refused, and what to do next."),
  started_by_you: z.boolean(),
  started_at: z.string().describe("When the report was started, in UTC."),
  updated_at: z.string().describe("When the run last made progress, in UTC."),
  summary: summaryShape.nullable().describe("A short summary of the finished report; null until it is built."),
});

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
      const tenant = getTenant(ctx);
      const thisYear = new Date().getUTCFullYear();
      if (year > thisYear) return toolError(`${year} hasn't started yet. Choose ${thisYear} or an earlier year.`);

      // 1. Is a report for this year already being built in this company?
      //    A row can say "running" for a run that died without recording it
      //    (stopped by an operator, say): Cloudflare knows, so ask, and mark
      //    such a row failed rather than block the year for ever.
      const running = await withStorage("check for a report already running", () =>
        forTenant(ctx, (db, { orgId }) => findRunningReport(db, orgId, year), { readOnly: true }),
      );
      if (!running.ok) return running.error;
      if (running.value) {
        const state = await runState(running.value);
        if (!runIsOver(state)) {
          return toolError(
            `A ${year} report is already being built in your company (report_id ${running.value}). Follow it with get_report_status instead of starting another.`,
          );
        }
        const cleared = await withStorage("clear a report whose run had stopped", () =>
          forTenant(ctx, (db, { orgId }) => markFailed(db, orgId, running.value as string, "stopped", state.error ?? "The run stopped without finishing.")),
        );
        if (!cleared.ok) return cleared.error;
      }

      // 2. The row first, so the report can be looked up from the first
      //    moment and the run always finds it. Migration 0016 refuses a second
      //    running report for the year if another call got here first.
      const reportId = crypto.randomUUID();
      const inserted = await withStorage("record the report", () =>
        forTenant(ctx, async (db, { orgId }) => {
          try {
            await insertReport(db, orgId, reportId, tenant.userId, year);
            return true;
          } catch (error) {
            if ((error as { code?: string }).code === "23505") return false;
            throw error;
          }
        }),
      );
      if (!inserted.ok) return inserted.error;
      if (!inserted.value) return toolError(`A ${year} report was started in your company a moment ago. Use get_report_status to follow it.`);

      // 3. Start the run, with the tenant envelope (company, user, request)
      //    as its params. No role travels: each step re-reads it.
      try {
        await startReportRun({ v: 1, tenant: tenantEnvelope(tenant), reportId, year });
      } catch (error) {
        console.error(JSON.stringify({ event: "report_start_failed", orgId: tenant.orgId, reportId, requestId: tenant.requestId, ...safeErrorSummary(error) }));
        await withStorage("record that the report could not start", () =>
          forTenant(ctx, (db, { orgId }) => markFailed(db, orgId, reportId, "start", "The report could not be started (a temporary problem). Try again in a minute.")),
        );
        return toolError("The report could not be started just now (a temporary problem). Try again in a minute.");
      }

      console.log(JSON.stringify({ event: "report_started", orgId: tenant.orgId, reportId, requestId: tenant.requestId, year }));
      const result = { report_id: reportId, year, status: "running" as const };
      return {
        content: [{ type: "text", text: `The ${year} sales report is being built (report_id ${reportId}). Check on it with get_report_status.` }],
        structuredContent: result,
      };
    }),
  );

  server.registerTool(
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

      // 2. Only for a report that should still be moving: does Cloudflare
      //    agree? A run that errored before it could record why (or was
      //    stopped by an operator) shows up here as failed, with safe words.
      let status = row.status;
      let error = row.reason;
      if (row.status === "running") {
        const state = await runState(row.report_id);
        if (runIsOver(state)) {
          status = "failed";
          error = state.error ?? "The run stopped without finishing.";
        }
      }

      const result: Status = {
        report_id: row.report_id,
        year: row.year,
        status,
        finished: status !== "running",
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
    top_products: r.top_products.slice(0, 3).map((p) => ({ product: p.product, sales: p.sales })),
    top_customers: r.top_customers.slice(0, 3).map((c) => ({ customer: c.customer, sales: c.sales })),
  };
}

/** A short text answer for clients that don't read structuredContent. */
function text(s: Status): string {
  const head = `Sales report ${s.report_id} (${s.year}): `;
  switch (s.status) {
    case "running": {
      const pages = s.pages_total === null ? "" : ` (${s.pages_done} of ${s.pages_total} pages read)`;
      return `${head}still being built, at step ${s.current_step}${pages}.`;
    }
    case "failed":
    case "refused":
    case "expired":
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
