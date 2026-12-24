import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { authFromEnv } from "../auth/auth";
import { forTenant, type TenantDb } from "../db/tenant";
import {
  askConfirmation,
  cancelReport,
  closeReport,
  computeTotals,
  MAX_PAGES,
  markConfirmed,
  markFailed,
  PAGE_SIZE,
  planPages,
  publishReport,
  readPage,
  registerReport,
  reportState,
  saveReport,
  setProgress,
} from "../sales/reports";
import { backgroundContext, lookupTenant, resolveWorkTenant, serviceContext } from "../tenant/context";
import { safeErrorSummary } from "../tools/errors";
import {
  APPROVAL_EVENT,
  APPROVAL_TIMEOUT,
  type ApprovalPayload,
  approvalPayloadSchema,
  buildReport,
  CONFIRM_ABOVE_MONTHS,
  CONFIRM_EVENT,
  CONFIRM_TIMEOUT,
  type ConfirmPayload,
  confirmPayloadSchema,
  REFUSED,
  refusalReason,
  type ReportParams,
  reportParamsSchema,
  type SalesReport,
} from "./report";

/**
 * generate_sales_report: the durable job behind a year-end sales report
 * (step 13, WORKFLOWS.md). One instance per report; the instance ID is the
 * report ID.
 *
 *   register        check the starter, write the report row
 *   plan-pages      count the period's orders, fix the snapshot, work out pages
 *   (ask-confirmation, wait-for-confirmation, apply-confirmation)
 *                   step 14: only for a report of more than 12 months. The
 *                   task shows input_required; tasks/update sends the answer
 *   read-page-1..N  read 200 orders a page, save the page's partial totals
 *   compute-totals  merge the pages into the report
 *   save-report       save it, status awaiting_approval
 *   wait-for-approval step.waitForEvent("report-approved"), up to 7 days
 *   publish           re-check approver (admin) and starter (member), then
 *                     publish, or end the report as refused with the reason
 *   (mark-expired)    only if nobody approved in time
 *   (mark-failed)     only if a step fails for good: record which and why
 *
 * HOW DURABLE EXECUTION SHAPES THIS CODE
 *
 * - Cloudflare saves each step's result under its NAME. After a crash, a
 *   redeploy or a wait, run() starts again from the top, and every step that
 *   already finished hands back its saved result without running again. So
 *   names are fixed strings, or built from earlier step results (read-page-3),
 *   never from the clock or a random value.
 * - Code outside a step may run more than once, so every database write is
 *   inside a step, and nothing outside a step does anything but decide which
 *   step comes next, from params or earlier step results.
 * - A step may also run more than once (a retry after a failure, or a step
 *   that finished its work but crashed before its result was saved), so each
 *   one is IDEMPOTENT: running it twice leaves the database as running it once.
 *   The comment on each step says why.
 * - Nothing is kept between steps but their small results. No database
 *   client, no rows: each step opens its own transaction through forTenant
 *   and the tenant router, exactly like a tool, and raw sales rows never leave
 *   Postgres (they would hit the 1 MiB step-result limit and sit in the
 *   instance's saved state).
 *
 * AUTHORITY AT RUN TIME
 *
 * The params carry only the tenant envelope (company, user, request), never a
 * role. Every step re-reads the starter's membership in D1 before it touches
 * data, because they may have been removed since the report was started. A
 * removed starter is a NonRetryableError: retrying would never fix it.
 */

/**
 * The retry policy of every database step. Defaults would be 5 retries over
 * about five minutes and a 10-minute timeout; this rides out a Neon or
 * Hyperdrive blip (10 s, 20 s, 40 s) without hiding a real bug for long, and
 * no single attempt may take more than 2 minutes.
 */
const DB_STEP: WorkflowStepConfig = {
  retries: { limit: 3, delay: "10 seconds", backoff: "exponential" },
  timeout: "2 minutes",
};

/** What run() returns: Cloudflare keeps it as the instance's output. */
export interface ReportOutput {
  reportId: string;
  status: "published" | "refused" | "expired" | "cancelled";
  totalOrders: number;
  reason?: string;
}

export class SalesReportWorkflow extends WorkflowEntrypoint<Env, ReportParams> {
  async run(event: Readonly<WorkflowEvent<ReportParams>>, step: WorkflowStep): Promise<ReportOutput> {
    // Checked outside any step: it depends only on the params, which never
    // change, so it takes the same path on every replay. Bad params can't be
    // fixed by retrying, and there is no trusted company to record a failure in.
    const parsed = reportParamsSchema.safeParse(event.payload);
    if (!parsed.success) {
      console.error(JSON.stringify({ event: "report_params_invalid", instanceId: event.instanceId, issues: parsed.error.issues.slice(0, 3).map((i) => i.path.join(".")) }));
      throw new NonRetryableError("The report's parameters are not valid.", REFUSED);
    }
    const params = parsed.data;
    const { reportId, year } = params;
    // Step 14: the last year of a report over several years (the same as year for one year).
    const lastYear = params.lastYear ?? year;
    const months = 12 * (lastYear - year + 1);
    const period = lastYear === year ? String(year) : `${year} to ${lastYear}`;

    // Which step is running, for the failure record below. Set outside the
    // steps, from the same code path every replay takes, so it is always right.
    let current = "register";
    try {
      // 1. register. IDEMPOTENT: INSERT ... ON CONFLICT DO NOTHING, then a read.
      //    A second run finds the row it (or start_sales_report) wrote and
      //    changes nothing.
      await step.do("register", DB_STEP, () =>
        this.asStarter(params, async (db, orgId) => {
          const row = await registerReport(db, orgId, reportId, params.tenant.userId, year);
          if (!row || row.started_by !== params.tenant.userId || row.year !== year || (row.last_year ?? year) !== lastYear) {
            throw new NonRetryableError("This report ID belongs to a different report.", REFUSED);
          }
          if (row.status !== "running") throw new NonRetryableError(`This report is already ${row.status.replace("_", " ")}.`, REFUSED);
          await setProgress(db, orgId, reportId, "register");
          return { ok: true };
        }),
      );

      // 2. plan-pages. IDEMPOTENT: it only reads, then SETS pages_total (an
      //    UPDATE to a value, not an increment). Its result, including the
      //    snapshot's highest order ID, is saved, so the pages below always
      //    use the plan of the first successful run, even if new orders arrive.
      current = "plan-pages";
      const plan = await step.do("plan-pages", DB_STEP, () =>
        this.asStarter(params, async (db, orgId) => {
          const { orders, maxOrderId } = await planPages(db, orgId, year, params.lastYear ?? null);
          const pagesTotal = Math.ceil(orders / PAGE_SIZE);
          if (pagesTotal > MAX_PAGES) {
            throw new NonRetryableError(`${period} has ${orders} orders, more than the ${MAX_PAGES * PAGE_SIZE} one report can hold.`, REFUSED);
          }
          await setProgress(db, orgId, reportId, "plan-pages", { total: pagesTotal, done: 0 });
          return { orders, maxOrderId, pagesTotal };
        }),
      );

      // 2b. Step 14: a report of more than 12 months asks the user to confirm
      //     its size first (the task's input_required), unless they already
      //     did (sizeConfirmed: the two-call fallback). See confirmSize below.
      if (months > CONFIRM_ABOVE_MONTHS && params.sizeConfirmed !== true) {
        current = "confirm-size";
        const answer = await this.confirmSize(params, step, plan.orders);
        if (!answer.go) {
          console.log(JSON.stringify({ event: "report_cancelled", orgId: params.tenant.orgId, reportId, requestId: params.tenant.requestId, step: "confirm-size" }));
          return { reportId, status: "cancelled", totalOrders: 0, reason: answer.reason };
        }
      }

      // 3. read-page-1 .. read-page-N. IDEMPOTENT: each page is fixed by the
      //    cursor the previous page saved (keyset paging, up to the snapshot),
      //    so a retry reads the same orders; and it first deletes its own
      //    page's rows, then inserts them, in one transaction, so it replaces
      //    rather than adds. The primary key (report, page, dimension, key)
      //    would refuse a second copy anyway.
      //    The loop runs from saved results only: pagesTotal from the plan,
      //    each cursor from the page before.
      let afterOrderId = "0";
      for (let pageNo = 1; pageNo <= plan.pagesTotal; pageNo++) {
        current = `read-page-${pageNo}`;
        const page = await step.do(`read-page-${pageNo}`, DB_STEP, () =>
          this.asStarter(params, async (db, orgId) => {
            const read = await readPage(db, orgId, { reportId, year, lastYear: params.lastYear ?? null, pageNo, afterOrderId, maxOrderId: plan.maxOrderId });
            await setProgress(db, orgId, reportId, `read-page-${pageNo}`, { done: pageNo });
            return read;
          }),
        );
        // Fewer orders than planned (some were deleted meanwhile): stop early.
        if (page.orders === 0 || page.lastOrderId === null) break;
        afterOrderId = page.lastOrderId;
      }

      // 4. compute-totals. IDEMPOTENT: it only reads the parts and sums them
      //    in Postgres; the same parts always give the same report. Its result
      //    (a few KB) is the report itself, saved by Cloudflare for step 5.
      current = "compute-totals";
      const report: SalesReport = await step.do("compute-totals", DB_STEP, () =>
        this.asStarter(params, async (db, orgId) => {
          const totals = await computeTotals(db, orgId, reportId);
          await setProgress(db, orgId, reportId, "compute-totals");
          return buildReport(year, totals, lastYear);
        }),
      );

      // 5. save-report. IDEMPOTENT: UPDATE ... WHERE status = 'running' sets
      //    the report and moves it to awaiting_approval; a second run finds it
      //    no longer running and changes nothing. Deleting the parts again
      //    deletes nothing. Both happen in one transaction, so a crash leaves
      //    either both done or neither.
      current = "save-report";
      await step.do("save-report", DB_STEP, () =>
        this.asStarter(params, async (db, orgId) => {
          await saveReport(db, orgId, reportId, report);
          return { saved: true };
        }),
      );

      console.log(JSON.stringify({ event: "report_saved", orgId: params.tenant.orgId, reportId, requestId: params.tenant.requestId, orders: report.total_orders }));

      // 6. wait-for-approval. The run now WAITS for approve_report to send it
      //    a "report-approved" event. While it waits, the instance is not
      //    running anywhere: Cloudflare hibernates it (status "waiting"), it
      //    uses no CPU, it doesn't count towards the concurrency limit of 5
      //    or the account's 100 running instances, and a redeploy doesn't
      //    disturb it. Its saved step results stay in Cloudflare's storage.
      //    When the event arrives (or the time runs out), run() starts again
      //    from the top, every finished step above hands back its saved
      //    result in a moment, and execution continues here. An event sent
      //    before the run got here is kept and delivered when it arrives.
      //    Not inside a step.do: a wait is a step of its own.
      current = "wait-for-approval";
      let approval: ApprovalPayload;
      try {
        const event = await step.waitForEvent<ApprovalPayload>("wait-for-approval", { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT });
        const parsed = approvalPayloadSchema.safeParse(event.payload);
        if (!parsed.success) throw new NonRetryableError("The approval could not be read, so the report was not published. Approve it again.", REFUSED);
        approval = parsed.data;
      } catch (error) {
        if (refusalReason(error) !== null) throw error;
        // waitForEvent throws when its timeout passes. IDEMPOTENT: it only
        // closes a report still awaiting approval. It runs as the system:
        // nobody's authority is needed to say "nobody approved this".
        const reason = `Nobody approved this report within ${APPROVAL_TIMEOUT}, so it was not published. Start a new report for up-to-date numbers.`;
        await step.do("mark-expired", DB_STEP, async () => {
          const ctx = await serviceContext(params.tenant);
          await forTenant(ctx, (db, { orgId }) => closeReport(db, orgId, reportId, "expired", "wait-for-approval", reason));
          return { expired: true };
        });
        console.log(JSON.stringify({ event: "report_expired", orgId: params.tenant.orgId, reportId, requestId: params.tenant.requestId }));
        return { reportId, status: "expired", totalOrders: report.total_orders, reason };
      }

      // 7. publish. AUTHORITY AT RUN TIME: the approval may be minutes or days
      //    old, so right now, in the same step that publishes, read the
      //    database again: is the approver STILL an admin of this company, and
      //    is the starter STILL a member? If either lost the right, the report
      //    ends as refused, with the reason, and nothing is published.
      //    IDEMPOTENT: both UPDATEs change only a report still awaiting
      //    approval, so a retry (or a second approval) can't publish twice or
      //    turn a refusal into a publication; it reads back what happened.
      current = "publish";
      const outcome = await step.do("publish", DB_STEP, async () => {
        const auth = authFromEnv(this.env);
        const approver = await lookupTenant(auth, approval.approverId, params.tenant.orgId, approval.requestId);
        const starter = await resolveWorkTenant(auth, params.tenant);
        const refusal = !approver.ok
          ? "The admin who approved this report is no longer a member of this company, so it was not published. Another admin can approve a new report."
          : approver.tenant.role !== "admin"
            ? "The person who approved this report is no longer an admin of this company, so it was not published. An admin can approve a new report."
            : !starter.ok
              ? "The person who asked for this report is no longer a member of this company, so it was not published."
              : null;

        if (refusal !== null || !approver.ok) {
          const reason = refusal ?? "";
          const ctx = await serviceContext(params.tenant);
          await forTenant(ctx, (db, { orgId }) => closeReport(db, orgId, reportId, "refused", "publish", reason));
          return { status: "refused" as const, reason };
        }

        // Published as the approver: forTenant with their freshly checked
        // tenant, so the tenant router and row-level security apply as for any tool.
        return forTenant(backgroundContext(approver.tenant), async (db, { orgId }) => {
          if (await publishReport(db, orgId, reportId, approval.approverId)) return { status: "published" as const };
          // Nothing changed: an earlier attempt of this step already decided. Say what it decided.
          const now = await reportState(db, orgId, reportId);
          return now?.status === "published" ? { status: "published" as const } : { status: "refused" as const, reason: now?.reason ?? "This report was no longer waiting for approval." };
        });
      });

      console.log(JSON.stringify({ event: `report_${outcome.status}`, orgId: params.tenant.orgId, reportId, requestId: approval.requestId, approver: approval.approverId }));
      return { reportId, totalOrders: report.total_orders, ...outcome };
    } catch (error) {
      // A step failed for good: its retries ran out, or it refused. Record it
      // so get_report_status can say which step and what to do next, then
      // rethrow so Cloudflare shows the instance as errored too.
      const refusal = refusalReason(error);
      const refused = refusal !== null;
      const reason = refused
        ? refusal
        : `The report stopped at step ${current} after several tries. Start a new report; if it fails again, check the server's logs.`;
      console.error(JSON.stringify({ event: "report_failed", orgId: params.tenant.orgId, reportId, requestId: params.tenant.requestId, step: current, refused, ...safeErrorSummary(error) }));
      // IDEMPOTENT: UPDATE ... WHERE status = 'running'. It runs as the system
      // (serviceContext), not as the starter: recording the failure of a
      // removed starter's report needs no one's authority, and still goes
      // through forTenant, so the company and row-level security apply.
      await step
        .do("mark-failed", DB_STEP, async () => {
          const ctx = await serviceContext(params.tenant);
          await forTenant(ctx, (db, { orgId }) => markFailed(db, orgId, reportId, current, reason));
          return { recorded: true };
        })
        .catch((markError: unknown) => console.error(JSON.stringify({ event: "report_mark_failed_error", reportId, ...safeErrorSummary(markError) })));
      throw error;
    }
  }

  /**
   * Step 14: the size confirmation of a report of more than 12 months.
   *
   *   ask-confirmation       IDEMPOTENT: moves a RUNNING report to
   *                          needs_confirmation with the planned orders; a
   *                          repeat finds it already moved. tasks/get now shows
   *                          the task as input_required, with an elicitation form.
   *   wait-for-confirmation  step.waitForEvent("size-confirmed"), up to 1 day.
   *                          The instance hibernates meanwhile, like the approval wait.
   *   apply-confirmation     AUTHORITY AT RUN TIME: the answer may come hours
   *                          later, so right now it checks that the answer is
   *                          the starter's (tasks/update checked it too) and
   *                          that the starter is STILL a member. A removed
   *                          starter's report is cancelled with that reason.
   *                          Declined: cancelled. Confirmed: running again.
   *                          IDEMPOTENT: both UPDATEs move only a report still
   *                          needs_confirmation.
   *   (cancel-unconfirmed)   nobody answered in time: cancelled, with the reason
   *                          (also checking whether the starter was removed).
   *
   * Cancelling runs as the system (serviceContext): saying "this report was
   * cancelled" needs no one's authority, and still goes through forTenant.
   */
  private async confirmSize(params: ReportParams, step: WorkflowStep, plannedOrders: number): Promise<{ go: true } | { go: false; reason: string }> {
    const { reportId } = params;
    await step.do("ask-confirmation", DB_STEP, () =>
      this.asStarter(params, async (db, orgId) => {
        await askConfirmation(db, orgId, reportId, plannedOrders);
        return { asked: true };
      }),
    );

    const removed = "The person who asked for this report was removed from the company while it waited for confirmation, so it was cancelled.";
    const cancel = (stepName: string, at: string, reason: string) =>
      step.do(stepName, DB_STEP, async () => {
        const ctx = await serviceContext(params.tenant);
        await forTenant(ctx, (db, { orgId }) => cancelReport(db, orgId, reportId, at, reason));
        return { go: false as const, reason };
      });

    let answer: ConfirmPayload | null;
    try {
      const event = await step.waitForEvent<ConfirmPayload>("wait-for-confirmation", { type: CONFIRM_EVENT, timeout: CONFIRM_TIMEOUT });
      const parsed = confirmPayloadSchema.safeParse(event.payload);
      answer = parsed.success ? parsed.data : null;
    } catch (error) {
      if (refusalReason(error) !== null) throw error;
      // The wait timed out. Was the starter removed meanwhile? Then say that.
      return step.do("cancel-unconfirmed", DB_STEP, async () => {
        const starter = await resolveWorkTenant(authFromEnv(this.env), params.tenant);
        const reason =
          !starter.ok && starter.reason === "not_member" ? removed : `Nobody confirmed this report within ${CONFIRM_TIMEOUT}, so it was cancelled. Start it again to run it.`;
        const ctx = await serviceContext(params.tenant);
        await forTenant(ctx, (db, { orgId }) => cancelReport(db, orgId, reportId, "wait-for-confirmation", reason));
        return { go: false as const, reason };
      });
    }

    const decided = await step.do("apply-confirmation", DB_STEP, async () => {
      if (answer === null) return { go: false as const, reason: "The confirmation could not be read, so the report was cancelled. Start it again to run it." };
      if (answer.userId !== params.tenant.userId) {
        return { go: false as const, reason: "The confirmation did not come from the person who asked for this report, so it was cancelled." };
      }
      const starter = await resolveWorkTenant(authFromEnv(this.env), params.tenant);
      if (!starter.ok) {
        if (starter.reason === "not_member") return { go: false as const, reason: removed };
        throw new NonRetryableError("This company's data can't be reached from this server right now.", REFUSED);
      }
      if (!answer.confirmed) return { go: false as const, reason: "You chose not to run this report, so it was cancelled." };
      await forTenant(backgroundContext(starter.tenant), (db, { orgId }) => markConfirmed(db, orgId, reportId));
      return { go: true as const };
    });
    if (decided.go) return decided;
    return cancel("cancel-declined", "apply-confirmation", decided.reason);
  }

  /**
   * Runs one step's database work as the report's starter: re-reads their
   * membership NOW, then opens a transaction on their company's database
   * through forTenant (tenant router, row-level security). A starter who was
   * removed ends the report: a NonRetryableError skips the remaining retries.
   */
  private async asStarter<T>(params: ReportParams, work: (db: TenantDb, orgId: string) => Promise<T>): Promise<T> {
    // A thrown error here (D1 unreachable) is retried like any other.
    const found = await resolveWorkTenant(authFromEnv(this.env), params.tenant);
    if (!found.ok) {
      if (found.reason === "not_member") {
        throw new NonRetryableError("The person who asked for this report is no longer a member of this company, so it was not finished.", REFUSED);
      }
      // database_unbound or unrecognised: a configuration problem, which a
      // retry in a few seconds won't fix.
      throw new NonRetryableError("This company's data can't be reached from this server right now.", REFUSED);
    }
    return forTenant(backgroundContext(found.tenant), (db, { orgId }) => work(db, orgId));
  }
}
