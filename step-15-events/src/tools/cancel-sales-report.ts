import { type McpServer, ProtocolError } from "@modelcontextprotocol/server";
import { z } from "zod";
import { cancelReportTask } from "../tasks/report-task";
import { safeErrorSummary, toolError } from "./errors";
import { withWriteLimit } from "./write-limit";

/**
 * cancel_sales_report (step 14): tasks/cancel for clients without Tasks.
 *
 * A client with the Tasks extension cancels a report task with tasks/cancel.
 * ChatGPT (today) has no tasks/* calls, so without this tool a report it
 * started could not be stopped at all. The tool runs exactly the same code as
 * tasks/cancel (src/tasks/report-task.ts): the same company and the same
 * people (the starter, or an admin of the company), the row marked cancelled
 * first, then the Workflow run terminated.
 */
export function registerCancelSalesReport(server: McpServer): void {
  server.registerTool(
    "cancel_sales_report",
    {
      title: "Cancel a sales report",
      description:
        "Stop a sales report that is still being built or is waiting for its size to be confirmed, so it is never finished or " +
        "published. Only the person who started it, or an admin of the company, can cancel it. A report that is already built " +
        "can't be cancelled (it simply isn't approved). This can't be undone: check with the user before calling it. Clients that " +
        "follow the report as an MCP task can use tasks/cancel instead.",
      inputSchema: z.strictObject({
        report_id: z.uuid("report_id must be the report_id generate_sales_report or start_sales_report returned.").describe("The report to stop."),
      }),
      outputSchema: z.object({
        report_id: z.uuid(),
        cancelled: z.boolean().describe("True if this call stopped it; false if it had already been built or ended."),
      }),
      // It ends a report for good (destructive, irreversible), though it
      // deletes no data. Cancelling twice has the effect of once (idempotent).
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    withWriteLimit(async ({ report_id }, ctx) => {
      let cancelled: boolean;
      try {
        cancelled = await cancelReportTask(ctx, report_id);
      } catch (error) {
        // "Not found": another company's report, a colleague's (for a member), or a wrong ID, all alike.
        if (error instanceof ProtocolError) {
          return toolError(`No report ${report_id} that you can cancel. Check the ID with get_report_status.`);
        }
        console.error(JSON.stringify({ event: "report_cancel_failed", ...safeErrorSummary(error) }));
        return toolError("The report couldn't be cancelled just now. Check get_report_status, and try again in a minute.");
      }
      return {
        content: [
          {
            type: "text",
            text: cancelled
              ? `Report ${report_id} is cancelled, and its background run is stopped.`
              : `Report ${report_id} had already been built or ended, so nothing changed. get_report_status shows how it ended.`,
          },
        ],
        structuredContent: { report_id, cancelled },
      };
    }),
  );
}
