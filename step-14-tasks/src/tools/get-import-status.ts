import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/tenant";
import { importFailureReasons, importFailures, importStatus } from "../sales/imports";
import { getTenant } from "../tenant/context";
import { toolError, withStorage } from "./errors";

/** At most this many failed orders are listed one by one; past it, reasons are grouped. */
const LISTED_FAILURES = 10;
/** At most this many reason groups. */
const REASON_GROUPS = 5;

const inputSchema = z.strictObject({
  import_id: z
    .uuid("import_id must be the ID bulk_import_orders returned.")
    .optional()
    .describe("The import_id bulk_import_orders returned. Leave it out for the signed-in user's most recent import."),
});

const failure = z.object({
  order_number: z.string(),
  csv_lines: z.string().describe("The CSV line numbers of this order, for example 2-3."),
  reason: z.string(),
});

const outputSchema = z.object({
  import_id: z.uuid(),
  started_at: z.string().describe("When the import was started, in UTC."),
  state: z
    .enum(["waiting", "running", "finished", "stopped"])
    .describe("waiting: no order handled yet; running: some handled; finished: every order done or failed; stopped: the import was stopped, see stop_reason."),
  finished: z.boolean().describe("True when every order in the import is either done or failed, so nothing more will change."),
  total: z.number().int().describe("Orders in the CSV."),
  done: z.number().int().describe("Orders saved."),
  failed: z.number().int().describe("Orders not saved."),
  pending: z.number().int().describe("Orders still waiting to be handled in the background."),
  stop_reason: z.string().nullable(),
  failures: z.array(failure).describe(`The first ${LISTED_FAILURES} failed orders, in CSV order.`),
  more_failures: z.number().int().describe("Failed orders not listed in failures."),
  failure_reasons: z
    .array(z.object({ reason: z.string(), orders: z.number().int() }))
    .describe(`When more than ${LISTED_FAILURES} orders failed: the most common reasons and how many orders each, so the user can fix them in one go.`),
});

type Status = z.infer<typeof outputSchema>;

/**
 * get_import_status (step 12): how far a bulk import has got.
 *
 * It answers only about the caller's OWN imports in their current company:
 * the query filters on the company and on started_by = the signed-in user, and
 * row-level security keeps other companies out as well. A colleague's import
 * ID gets the same "not found" as a made-up one, so nobody can learn which
 * import IDs exist.
 *
 * The answer stays small whatever the size of the import: counts, at most 10
 * failed orders, and, when more failed, the reasons grouped and counted.
 */
export function registerGetImportStatus(server: McpServer): void {
  server.registerTool(
    "get_import_status",
    {
      title: "Get bulk import status",
      description:
        "Report the progress of one of the signed-in user's bulk order imports: how many orders were saved, how many failed " +
        "and why, how many are still waiting, and whether the import has finished. Pass the import_id bulk_import_orders " +
        "returned, or leave it out for the user's most recent import. Orders are saved in the background over a few seconds " +
        "to a few minutes; if it isn't finished, tell the user and offer to check again rather than calling it in a loop. " +
        "It only reads; it never retries or changes an import.",
      inputSchema,
      outputSchema,
      // Reads only, the same answer for the same state, and nothing outside Stockroom.
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ import_id }, ctx) => {
      const { userId } = getTenant(ctx);
      const read = await withStorage("read the import status", () =>
        forTenant(
          ctx,
          async (db, { orgId }) => {
            const run = await importStatus(db, orgId, userId, import_id ?? null);
            if (!run) return null;
            const failures = run.failed > 0 ? await importFailures(db, orgId, run.import_id, LISTED_FAILURES) : [];
            const reasons = run.failed > LISTED_FAILURES ? await importFailureReasons(db, orgId, run.import_id, REASON_GROUPS) : [];
            return { run, failures, reasons };
          },
          { readOnly: true },
        ),
      );
      if (!read.ok) return read.error;
      if (!read.value) {
        return toolError(
          import_id
            ? `No import ${import_id} was started by you in this company. Check the ID, or leave import_id out for your most recent import.`
            : "You haven't started any bulk import in this company yet. Use bulk_import_orders to start one.",
        );
      }

      const { run, failures, reasons } = read.value;
      const settled = run.done + run.failed;
      const finished = settled >= run.total_items;
      const status: Status = {
        import_id: run.import_id,
        started_at: run.created_at,
        state: run.status === "stopped" ? "stopped" : finished ? "finished" : settled === 0 ? "waiting" : "running",
        finished,
        total: run.total_items,
        done: run.done,
        failed: run.failed,
        pending: Math.max(0, run.total_items - settled),
        stop_reason: run.stop_reason,
        failures: failures.map((f) => ({ order_number: f.order_number, csv_lines: f.csv_lines, reason: f.reason ?? "No reason recorded." })),
        more_failures: Math.max(0, run.failed - failures.length),
        failure_reasons: reasons,
      };
      return { content: [{ type: "text", text: summary(status) }], structuredContent: status };
    },
  );
}

/** A short text answer for clients that don't read structuredContent. */
function summary(s: Status): string {
  const head =
    s.state === "stopped"
      ? `Import ${s.import_id} was stopped: ${s.stop_reason ?? "no reason recorded"}.`
      : s.finished
        ? `Import ${s.import_id} has finished.`
        : `Import ${s.import_id} is still ${s.state === "waiting" ? "waiting to start" : "running"}.`;
  const counts = ` ${s.done} of ${s.total} orders saved, ${s.failed} failed${s.pending > 0 ? `, ${s.pending} still waiting` : ""}.`;
  const listed = s.failures.length > 0 ? `\nFailed: ${s.failures.map((f) => `${f.order_number} (line ${f.csv_lines}): ${f.reason}`).join("; ")}` : "";
  const more =
    s.more_failures > 0
      ? `\n${s.more_failures} more failed. Most common reasons: ${s.failure_reasons.map((r) => `${r.reason} (${r.orders})`).join("; ")}.`
      : "";
  return head + counts + listed + more;
}
