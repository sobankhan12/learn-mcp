import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/tenant";
import { CONFIRM_ABOVE_MONTHS } from "../reports/report";
import { startReport } from "../reports/start";
import { PAGE_SIZE, planPages } from "../sales/reports";
import { declaresFormElicitation, declaresTasksExtension } from "../tasks/protocol";
import { reportTaskHandle } from "../tasks/report-task";
import type { ConfirmSizePayload, StartedReportPayload } from "../widgets/payloads";
import { widgetUri } from "../widgets/resources";
import { withStorage } from "./errors";
import { withWriteLimit } from "./write-limit";

/**
 * generate_sales_report (step 14): the sales report as an MCP task.
 *
 * - A client that supports the Tasks extension (it says so in this request's
 *   client capabilities) gets a task handle straight away. The handle's
 *   taskId is the Workflow instance ID, and the client follows it with
 *   tasks/get until the report is built, and may stop it with tasks/cancel
 *   (src/tasks/).
 * - Any other client (ChatGPT today) gets an ordinary answer with the
 *   report_id, and follows it with get_report_status, exactly like
 *   start_sales_report. The Tasks spec forbids sending a task to a client
 *   that didn't ask for one, and refusing the call would leave those
 *   clients with no report at all.
 *
 * A report of more than 12 months (last_year after year) must be confirmed:
 * - Tasks client that can show an elicitation form: the task itself asks
 *   (input_required), and the client answers with tasks/update.
 * - Any other client: the plain two-call fallback. The first call answers
 *   with the size and starts nothing; the model asks the user, then calls
 *   again with confirm_large: true.
 *
 * Both paths start the report the same way (src/reports/start.ts), so a
 * report started either way can be checked with get_report_status too.
 */

const year = z.int("must be a whole year, for example 2026.").min(2000, "There are no sales before 2000.").max(2100, "must be 2100 or earlier.");

const input = z.strictObject({
  year: year.describe("The first (or only) calendar year to report on, January to December, for example 2026. The current year gives the year so far."),
  last_year: year
    .optional()
    .describe(
      "For a report over several years: the last year, inclusive, at most two years after year (for example year 2024, last_year 2025). " +
        "Leave it out for one year. More than 12 months needs the user's confirmation of the size.",
    ),
  confirm_large: z
    .boolean()
    .optional()
    .describe(
      "Only for a report of more than 12 months, from a client without task confirmation: true once the user has confirmed the size " +
        "this tool reported. Never set it without asking the user.",
    ),
});

export function registerGenerateSalesReport(server: McpServer): void {
  // registerAppTool: server.registerTool plus the _meta.ui link to the
  // TaskStatus widget, which follows the report and then shows it.
  registerAppTool(
    server,
    "generate_sales_report",
    {
      title: "Generate a sales report",
      description:
        "Build a sales report for one calendar year, or up to three years with last_year, of the signed-in user's company: total " +
        "sales, orders and units, sales by month, and the top products and customers. It runs in the background. Clients that " +
        "support MCP Tasks get a task to follow and the finished report as its result; other clients get a report_id to follow " +
        "with get_report_status. Building takes from a few seconds to a few minutes. A report of more than 12 months asks the " +
        "user to confirm its size first: in a task it asks by itself; otherwise this tool answers with the size, and you call it " +
        "again with confirm_large: true after the user agrees. Don't start a second report for the same year while one is " +
        "running (it will refuse). A finished report waits for a company admin to approve it with approve_report before it is published.",
      inputSchema: input,
      // No outputSchema: the answer is either a task handle or a short text
      // answer, and an outputSchema would require structuredContent on both.
      // It writes a report row and starts a run (not read-only), changes or
      // deletes nothing (not destructive), and a second call starts a second
      // report (not idempotent). Everything happens inside Stockroom.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      // Hosts with MCP Apps show the TaskStatus widget: a progress bar while
      // the report is built, then the report. Others show the text.
      _meta: { ui: { resourceUri: widgetUri("task-status") } },
    },
    withWriteLimit(async ({ year, last_year, confirm_large }, ctx) => {
      const lastYear = last_year ?? year;
      const period = lastYear === year ? String(year) : `${year} to ${lastYear}`;
      const months = 12 * (lastYear - year + 1);
      const asTask = declaresTasksExtension(ctx);

      // A long report: who confirms its size?
      let sizeConfirmed = false;
      if (months > CONFIRM_ABOVE_MONTHS && lastYear <= year + 2) {
        if (confirm_large === true) {
          sizeConfirmed = true;
        } else if (!(asTask && declaresFormElicitation(ctx))) {
          // The two-call fallback: say how big it is, start nothing.
          const counted = await withStorage("count the orders", () =>
            forTenant(ctx, (db, { orgId }) => planPages(db, orgId, year, lastYear), { readOnly: true }),
          );
          if (!counted.ok) return counted.error;
          const pages = Math.max(1, Math.ceil(counted.value.orders / PAGE_SIZE));
          // The same size, for the TaskStatus widget's confirmation card.
          const question: ConfirmSizePayload = { kind: "confirm_size", year, last_year: lastYear, months, orders: counted.value.orders, pages };
          return {
            structuredContent: question,
            content: [
              {
                type: "text",
                text:
                  `Not started yet: a report for ${period} covers ${months} months, ${counted.value.orders} orders in ${pages} page${pages === 1 ? "" : "s"}, ` +
                  "which is more than a year of orders. Tell the user the size and ask them to confirm (hosts with widgets show a " +
                  "confirmation card with a Run button, which starts it). If they agree in the chat, call generate_sales_report " +
                  "again with the same years and confirm_large: true.",
              },
            ],
          };
        }
        // Otherwise the task asks the user itself (input_required).
      }

      const started = await startReport(ctx, year, { ...(last_year !== undefined && { lastYear: last_year }), sizeConfirmed });
      if (!started.ok) return started.error;

      // The row and the run both exist now, so tasks/get can already answer
      // for this ID (the spec's rule before a handle may be sent).
      // The handle type is wider than the SDK's CallToolResult, which doesn't
      // know resultType: "task"; the SDK passes it through as it is.
      if (asTask) return reportTaskHandle(started.reportId, period) as unknown as { content: [] };

      // The report it started, for the TaskStatus widget, which follows it
      // with get_report_status. (No outputSchema: see above.)
      const startedReport: StartedReportPayload = { report_id: started.reportId, year, last_year: last_year ?? null, status: "running" };
      return {
        content: [
          {
            type: "text",
            text: `The ${period} sales report is being built (report_id ${started.reportId}). Check on it with get_report_status.`,
          },
        ],
        structuredContent: startedReport,
      };
    }),
  );
}
