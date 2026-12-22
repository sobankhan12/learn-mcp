import { env } from "cloudflare:workers";
import { APPROVAL_EVENT, type ApprovalPayload, CONFIRM_EVENT, type ConfirmPayload, type ReportParams, refusalReason } from "./report";

/**
 * The tools' side of the SALES_REPORT Workflow binding (cloudflare.config.ts):
 * start a run, and ask Cloudflare how one is doing. Tools call these only
 * AFTER they have found the report's row in the caller's company, so a run ID
 * is never trusted on its own.
 */

/** The params type the binding carries; the config builds the binding from a worker name, so it is untyped there. */
type ReportWorkflow = Workflow<ReportParams>;
const workflow = () => env.SALES_REPORT as unknown as ReportWorkflow;

/** Starts the run whose instance ID is the report ID. Returns as soon as Cloudflare has queued it. */
export async function startReportRun(params: ReportParams): Promise<void> {
  await workflow().create({ id: params.reportId, params });
}

/** How Cloudflare sees a run, in words safe to show the user. */
export interface RunState {
  /** queued, running, waiting, paused, errored, terminated, complete, ...; null if Cloudflare no longer has the run. */
  status: string | null;
  /** Why it ended, if it errored: the refusal's own words, or a plain sentence; never a raw database error. */
  error: string | null;
}

/**
 * Asks Cloudflare for a run's status. Finished runs are kept 3 days on the
 * free plan, after which get() throws: then the report's row in Neon is the
 * only record, which is why every step writes its progress there.
 */
export async function runState(reportId: string): Promise<RunState> {
  try {
    const instance = await workflow().get(reportId);
    const { status, error } = await instance.status();
    const shown = status === "errored" ? (refusalReason(error) ?? "A step failed after several tries.") : status === "terminated" ? "The run was stopped by an operator." : null;
    return { status, error: shown };
  } catch {
    return { status: null, error: null };
  }
}

/** A run that will never move again: its row can't still be "running" for real. */
export const runIsOver = (state: RunState) => state.status === "errored" || state.status === "terminated";

/**
 * Sends the approval event to a waiting run (approve_report). The run is
 * waiting in step.waitForEvent for exactly this type; an event that arrives
 * early is kept until the run gets there. Throws if Cloudflare has no such run.
 */
export async function sendApproval(reportId: string, payload: ApprovalPayload): Promise<void> {
  const instance = await workflow().get(reportId);
  await instance.sendEvent({ type: APPROVAL_EVENT, payload });
}

/**
 * Step 14: sends the size confirmation (tasks/update) to a run waiting in
 * step.waitForEvent("size-confirmed"). Throws if Cloudflare has no such run.
 */
export async function sendConfirmation(reportId: string, payload: ConfirmPayload): Promise<void> {
  const instance = await workflow().get(reportId);
  await instance.sendEvent({ type: CONFIRM_EVENT, payload });
}

/**
 * Step 14: stops a run for good (tasks/cancel). Cloudflare ends the instance
 * as "terminated" and runs no further step. A run that has already finished
 * can't be terminated; that is not an error here, since the report's row
 * already says how it ended.
 */
export async function terminateRun(reportId: string): Promise<void> {
  try {
    const instance = await workflow().get(reportId);
    await instance.terminate();
  } catch (error) {
    const state = await runState(reportId);
    if (state.status === null || ["complete", "errored", "terminated"].includes(state.status)) return;
    throw error;
  }
}
