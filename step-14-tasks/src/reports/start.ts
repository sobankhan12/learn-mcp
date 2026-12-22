import type { ServerContext } from "@modelcontextprotocol/server";
import { forTenant } from "../db/tenant";
import { findRunningReport, insertReport, markFailed } from "../sales/reports";
import { getTenant } from "../tenant/context";
import { tenantEnvelope } from "../tenant/keys";
import { safeErrorSummary, type ToolErrorResult, toolError, withStorage } from "../tools/errors";
import { runIsOver, runState, startReportRun } from "./runs";

/**
 * Starting a sales report, shared by the two tools that do it (step 14):
 *
 *   start_sales_report     (step 13) answers with the report_id, for any client
 *   generate_sales_report  (step 14) answers with a task handle when the client
 *                          supports the Tasks extension, and like start_sales_report
 *                          when it doesn't
 *
 * Both start the same report in the same way, so the rules live here once.
 * The report ID is three things at once: the sales_reports row's key, the
 * Workflow instance ID and (for generate_sales_report) the task ID. It comes
 * from crypto.randomUUID(): 122 random bits, so nobody can guess another
 * report's ID (the Tasks spec requires task IDs that can't be guessed).
 *
 * The row is written BEFORE the run is created, and both finish before this
 * returns, so the report (and the task) can be looked up the moment its ID is
 * handed out. The Tasks spec requires exactly that for a task handle.
 */
export type StartedReport = { ok: true; reportId: string; year: number } | { ok: false; error: ToolErrorResult };

/** Step 14: a report over several years, and whether its size was confirmed already (the two-call fallback). */
export interface StartOptions {
  lastYear?: number;
  sizeConfirmed?: boolean;
}

export async function startReport(ctx: ServerContext, year: number, options: StartOptions = {}): Promise<StartedReport> {
  const tenant = getTenant(ctx);
  const thisYear = new Date().getUTCFullYear();
  const lastYear = options.lastYear ?? year;
  if (lastYear < year || lastYear > year + 2) return refuse("last_year must be from year to two years after it (a report covers at most 3 years).");
  if (lastYear > thisYear) return refuse(`${lastYear} hasn't started yet. Choose ${thisYear} or an earlier year.`);

  // 1. Is a report for this year already being built in this company?
  //    A row can say "running" for a run that died without recording it
  //    (stopped by an operator, say): Cloudflare knows, so ask, and mark
  //    such a row failed rather than block the year for ever.
  const running = await withStorage("check for a report already running", () =>
    forTenant(ctx, (db, { orgId }) => findRunningReport(db, orgId, year), { readOnly: true }),
  );
  if (!running.ok) return { ok: false, error: running.error };
  if (running.value) {
    const state = await runState(running.value);
    if (!runIsOver(state)) {
      return refuse(
        `A ${year} report is already being built in your company (report_id ${running.value}). Follow it with get_report_status instead of starting another.`,
      );
    }
    const cleared = await withStorage("clear a report whose run had stopped", () =>
      forTenant(ctx, (db, { orgId }) => markFailed(db, orgId, running.value as string, "stopped", state.error ?? "The run stopped without finishing.")),
    );
    if (!cleared.ok) return { ok: false, error: cleared.error };
  }

  // 2. The row first, so the report can be looked up from the first moment
  //    and the run always finds it. Migration 0016 refuses a second running
  //    report for the year if another call got here first.
  const reportId = crypto.randomUUID();
  const inserted = await withStorage("record the report", () =>
    forTenant(ctx, async (db, { orgId }) => {
      try {
        await insertReport(db, orgId, reportId, tenant.userId, year, options.lastYear ?? null);
        return true;
      } catch (error) {
        if ((error as { code?: string }).code === "23505") return false;
        throw error;
      }
    }),
  );
  if (!inserted.ok) return { ok: false, error: inserted.error };
  if (!inserted.value) return refuse(`A ${year} report was started in your company a moment ago. Use get_report_status to follow it.`);

  // 3. Start the run, with the tenant envelope (company, user, request) as
  //    its params. No role travels: each step re-reads it.
  try {
    await startReportRun({
      v: 1,
      tenant: tenantEnvelope(tenant),
      reportId,
      year,
      ...(options.lastYear !== undefined && options.lastYear !== year && { lastYear: options.lastYear }),
      ...(options.sizeConfirmed === true && { sizeConfirmed: true }),
    });
  } catch (error) {
    console.error(JSON.stringify({ event: "report_start_failed", orgId: tenant.orgId, reportId, requestId: tenant.requestId, ...safeErrorSummary(error) }));
    await withStorage("record that the report could not start", () =>
      forTenant(ctx, (db, { orgId }) => markFailed(db, orgId, reportId, "start", "The report could not be started (a temporary problem). Try again in a minute.")),
    );
    return refuse("The report could not be started just now (a temporary problem). Try again in a minute.");
  }

  console.log(JSON.stringify({ event: "report_started", orgId: tenant.orgId, reportId, requestId: tenant.requestId, year }));
  return { ok: true, reportId, year };
}

const refuse = (text: string): StartedReport => ({ ok: false, error: toolError(text) });
