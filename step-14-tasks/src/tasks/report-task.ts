import { ProtocolError, ProtocolErrorCode, type ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/tenant";
import { salesReportSchema } from "../reports/report";
import { type RunState, runState, sendConfirmation, terminateRun } from "../reports/runs";
import { cancelReport, type ReportStatusRow, reportStatus } from "../sales/reports";
import { getTenant } from "../tenant/context";
import { safeErrorSummary } from "../tools/errors";
import { reportStatusResult } from "../tools/sales-report";
import { type CreateTaskResult, type DetailedTask, type Task, taskNotFound, type ToolResult } from "./protocol";

/**
 * The sales report as an MCP task (step 14, TASKS.md).
 *
 * The task ID IS the report ID, which IS the Workflow instance ID. Nothing
 * about the task is stored anywhere else: every tasks/* call rebuilds it from
 * the sales_reports row (who started it, its status, step, pages and report)
 * and, while the row says "running", the Workflow instance's own status. So
 * any copy of this stateless Worker can answer for any task.
 *
 * OWNERSHIP. Every call reads the row in the caller's company only (forTenant:
 * the tenant router and row-level security). Then:
 *   tasks/get, tasks/update  only the user who started the report
 *   tasks/cancel             that user, or an admin of the same company
 * Anything else (another company's ID, a colleague's, an expired one, a made-up
 * one) gets the same "not found", so an ID reveals nothing. Cloudflare is
 * asked about (or told anything about) a run only after its row was found.
 */

/** The task is kept 7 days, as long as a built report waits for approval. Past that, tasks/* say "not found". */
export const REPORT_TASK_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** A report takes seconds to a minute or two; checking every 5 s is plenty. */
export const REPORT_TASK_POLL_MS = 5_000;

/** The one input a report task asks for. Keys are never reused within a task, and a task asks this at most once. */
export const CONFIRM_KEY = "confirm-size";

/** The handle generate_sales_report answers with, for a report startReport has just started. */
export function reportTaskHandle(reportId: string, period: string): CreateTaskResult {
  const now = new Date().toISOString();
  return {
    resultType: "task",
    content: [],
    taskId: reportId,
    status: "working",
    statusMessage: `Building the ${period} sales report.`,
    createdAt: now,
    lastUpdatedAt: now,
    ttlMs: REPORT_TASK_TTL_MS,
    pollIntervalMs: REPORT_TASK_POLL_MS,
  };
}

/** The row behind a task the caller may see, or "not found". */
async function ownReport(ctx: ServerContext, taskId: string, who: "starter" | "starter_or_admin"): Promise<ReportStatusRow> {
  const { userId, role } = getTenant(ctx);
  if (!UUID.test(taskId)) taskNotFound();
  const row = await forTenant(ctx, (db, { orgId }) => reportStatus(db, orgId, userId, taskId), { readOnly: true });
  if (!row) taskNotFound();
  const allowed = row.started_by === userId || (who === "starter_or_admin" && role === "admin");
  if (!allowed) taskNotFound();
  if (Date.parse(row.created_at) + REPORT_TASK_TTL_MS < Date.now()) taskNotFound();
  return row;
}

/** tasks/get. */
export async function getReportTask(ctx: ServerContext, taskId: string): Promise<DetailedTask> {
  const { userId } = getTenant(ctx);
  const row = await ownReport(ctx, taskId, "starter");
  return toTask(row, userId, row.status === "running" ? await runState(row.report_id) : null);
}

/**
 * tasks/cancel: cancels a report that isn't built yet, then terminates its
 * Workflow run so no further step runs (a cancelled report is never built,
 * approved or published later).
 *
 * The row is changed FIRST, as the caller, in the caller's company: from
 * that moment the run can't save or publish anything, because every step's
 * write moves only a running report. Then the run is terminated, which stops
 * the work. If the report was already built (or ended) by the time the row
 * was changed, nothing changes and nothing is terminated: cancellation is
 * cooperative, as the spec says, and the task stays as it ended.
 */
export async function cancelReportTask(ctx: ServerContext, taskId: string): Promise<boolean> {
  const tenant = getTenant(ctx);
  const row = await ownReport(ctx, taskId, "starter_or_admin");
  const reason = row.started_by === tenant.userId ? "You cancelled this report before it was built." : "A company admin cancelled this report before it was built.";
  const cancelled = await forTenant(ctx, (db, { orgId }) => cancelReport(db, orgId, row.report_id, "cancelled", reason));
  if (!cancelled) return false;
  await terminateRun(row.report_id);
  console.log(JSON.stringify({ event: "report_cancelled", orgId: tenant.orgId, reportId: row.report_id, requestId: tenant.requestId, by: tenant.userId }));
  return true;
}

/** What a client answers the confirmation with: the elicitation result, as the spec's inputResponses carry it. */
const confirmResponse = z.object({
  action: z.enum(["accept", "decline", "cancel"]),
  content: z.object({ confirm: z.boolean().optional() }).passthrough().optional(),
});

/**
 * tasks/update: the user's answer to the size confirmation, passed on to the
 * waiting run as a "size-confirmed" event.
 *
 * WHO MAY ANSWER. Only the user who started the report, in their company:
 * ownReport checks both, and protectMcp has re-read their membership for
 * this very request, so a removed user can't answer at all. The event carries
 * their user ID (from the verified token, never from the answer), and the run
 * checks again, when the answer arrives, that it is the starter's and that
 * the starter is still a member. A starter removed in between gets the report
 * cancelled, with that reason.
 *
 * Answers for other keys, or after the report stopped waiting, are ignored,
 * as the spec says. Accept with confirm: true runs the report; anything else
 * (decline, cancel, or confirm: false) cancels it.
 */
export async function answerReportTask(ctx: ServerContext, taskId: string, inputResponses: Record<string, unknown>): Promise<void> {
  const tenant = getTenant(ctx);
  const row = await ownReport(ctx, taskId, "starter");
  if (!Object.hasOwn(inputResponses, CONFIRM_KEY) || row.status !== "needs_confirmation") return;

  const parsed = confirmResponse.safeParse(inputResponses[CONFIRM_KEY]);
  if (!parsed.success) {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, `The answer to "${CONFIRM_KEY}" must be an elicitation result: { action, content: { confirm } }.`);
  }
  const confirmed = parsed.data.action === "accept" && parsed.data.content?.confirm === true;
  try {
    await sendConfirmation(row.report_id, { userId: tenant.userId, requestId: tenant.requestId, confirmed });
  } catch (error) {
    console.error(JSON.stringify({ event: "report_confirm_failed", orgId: tenant.orgId, reportId: row.report_id, requestId: tenant.requestId, ...safeErrorSummary(error) }));
    throw error;
  }
  console.log(JSON.stringify({ event: "report_confirm_sent", orgId: tenant.orgId, reportId: row.report_id, requestId: tenant.requestId, confirmed }));
}

/**
 * The row (and run) as a task. TASKS.md has the table.
 *
 *   running                      -> working, with the step as statusMessage
 *   needs_confirmation           -> input_required, with the elicitation form
 *   awaiting_approval, published -> completed; the result is get_report_status's
 *                                   answer plus the whole saved report
 *   failed before it was built   -> failed, with the reason (the run errored after its
 *                                   retries, or was refused) as the error, so the client
 *                                   and model see a finished failure they can explain
 *   refused, expired, or failed  -> completed, as before: the task had already completed
 *   after it was built              when the report was saved, and a finished task never
 *                                   changes state. The result's status says how the
 *                                   approval ended.
 *   cancelled                    -> cancelled, with the reason as statusMessage
 *
 * The task completes when the report is SAVED, not when it is published:
 * approving is another person's decision (an admin, with approve_report),
 * possibly days later, and only the client holding the task could answer an
 * input request. The Workflow goes on waiting for approval after the task ends.
 */
export function toTask(row: ReportStatusRow, userId: string, state: RunState | null): DetailedTask {
  const base: Task = {
    taskId: row.report_id,
    status: "working",
    createdAt: row.created_at,
    lastUpdatedAt: row.updated_at,
    ttlMs: REPORT_TASK_TTL_MS,
    pollIntervalMs: REPORT_TASK_POLL_MS,
  };
  const result = reportStatusResult(row, userId, state);
  const status = result.structuredContent.status;

  switch (status) {
    case "running":
      return { ...base, status: "working", statusMessage: progress(row) };
    case "needs_confirmation":
      return {
        ...base,
        status: "input_required",
        statusMessage: "Waiting for you to confirm the size of this report.",
        inputRequests: { [CONFIRM_KEY]: confirmRequest(row) },
      };
    case "cancelled":
      return { ...base, status: "cancelled", statusMessage: row.reason ?? "The report was cancelled." };
    case "awaiting_approval":
    case "published": {
      const report = salesReportSchema.safeParse(row.report);
      const full: ToolResult = {
        content: result.content,
        structuredContent: { ...result.structuredContent, ...(report.success && { report: report.data }) },
      };
      return {
        ...base,
        status: "completed",
        statusMessage:
          status === "published" ? "The report is built and published." : "The report is built. A company admin approves it with approve_report to publish it.",
        result: full,
      };
    }
    default: {
      const reason = result.structuredContent.error ?? `The report was ${status}.`;
      // Built before it ended: the task completed when it was saved, and stays completed.
      if (salesReportSchema.safeParse(row.report).success) {
        return { ...base, status: "completed", statusMessage: `The report was built, then ${status}: ${reason}`, result };
      }
      // Never built: a failed task. The code is JSON-RPC's internal error; the
      // message is the safe reason in words, never a raw database error.
      return { ...base, status: "failed", statusMessage: reason, error: { code: ProtocolErrorCode.InternalError, message: reason } };
    }
  }
}

/**
 * The confirmation as an elicitation request in form mode: what the report
 * covers and how big it is, and one yes-or-no field. The client shows it to
 * the user exactly as it would show a standalone elicitation.
 */
function confirmRequest(row: ReportStatusRow): { method: string; params: Record<string, unknown> } {
  const lastYear = row.last_year ?? row.year;
  const months = 12 * (lastYear - row.year + 1);
  const orders = row.planned_orders ?? 0;
  const pages = Math.max(1, Math.ceil(orders / 200));
  return {
    method: "elicitation/create",
    params: {
      mode: "form",
      message:
        `This sales report covers ${months} months (${row.year} to ${lastYear}): ${orders} orders, read in ${pages} ` +
        `page${pages === 1 ? "" : "s"}. That is more than a year of orders. Run it?`,
      requestedSchema: {
        type: "object",
        properties: {
          confirm: {
            type: "boolean",
            title: "Run this report",
            description: `Build the ${months}-month report of ${orders} orders.`,
            default: true,
          },
        },
        required: ["confirm"],
      },
    },
  };
}

/** Real stages from the row the Workflow's steps keep up to date, not time passed. */
function progress(row: ReportStatusRow): string {
  const step = row.current_step;
  if (step === "queued" || step === "register") return "Starting the sales report.";
  if (step === "plan-pages") return "Counting the orders to read.";
  if (step === "confirmed") return "Confirmed. Reading the orders.";
  if (step.startsWith("read-page-")) {
    return row.pages_total === null ? "Reading orders." : `Reading orders: ${row.pages_done} of ${row.pages_total} pages read.`;
  }
  if (step === "compute-totals") return "Adding up the totals.";
  if (step === "save-report") return "Saving the report.";
  return `Working (${step}).`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
