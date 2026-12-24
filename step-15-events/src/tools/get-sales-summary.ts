import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/tenant";
import { GROUP_BY, SUMMARY_SQL, SUMMARY_TOTALS_SQL } from "../sales/summary";
import { salesSummary } from "../widgets/payloads";
import { widgetUri } from "../widgets/resources";
import { toolError, withStorage } from "./errors";
import { backwardsRange, fromDate, pageSize, toDate } from "./inputs";

type Row = Record<string, string | number | null>;

/**
 * get_sales_summary: totals for the caller's company, grouped by month,
 * product or customer, plus the grand total for the whole range.
 *
 * The answer is at most 24 short rows and one totals line, however many
 * orders the company has, so it always fits the model's context. When there
 * are more groups than rows shown, the result says so.
 */
export function registerGetSalesSummary(server: McpServer): void {
  // registerAppTool: server.registerTool plus the _meta.ui link to the
  // SalesChart widget (step 9).
  registerAppTool(
    server,
    "get_sales_summary",
    {
      title: "Summarize sales",
      description:
        "Show the signed-in user's company's sales totals as a bar chart in the chat, grouped by month, product or customer: revenue " +
        "(PKR), orders, units and each group's share of revenue, plus the grand total for the date range. Use it when the user asks how " +
        "much, how sales are going, for a trend or a ranking, or to chart, graph, plot or compare sales: 'how have sales gone this " +
        "year?' (group_by month), 'what are our best-selling products?' (product), 'who are our top customers this quarter?' " +
        "(customer). by month shows the latest months, oldest first; by product or customer shows the biggest first. The chart shows " +
        "the numbers, so reply with the takeaway (the trend, the leader, anything surprising) rather than reading every bar out. " +
        "Not for seeing individual orders: use list_orders, which shows a table. Not for creating an order: use open_order_form.",
      inputSchema: z.strictObject({
        group_by: z
          .enum(GROUP_BY, { error: `group_by must be one of: ${GROUP_BY.join(", ")}.` })
          .describe("How to group the totals: month, product or customer."),
        from: fromDate,
        to: toDate,
        limit: pageSize(24, 12, "How many groups to show (months, products or customers)"),
      }),
      // Shared with the SalesChart widget (src/widgets/payloads.ts).
      outputSchema: salesSummary,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      // Hosts with MCP Apps draw the result as a bar chart; others show the
      // text, which stays the full answer.
      _meta: { ui: { resourceUri: widgetUri("sales-chart") } },
    },
    async ({ group_by, from, to, limit }, ctx) => {
      const backwards = backwardsRange(from, to);
      if (backwards) return toolError(backwards);

      const result = await withStorage(`summarize sales by ${group_by}`, () =>
        forTenant(ctx, async (db, { orgId }) => {
          const range = [orgId, from ?? null, to ?? null];
          const groups = (await db.query<Row & { all_groups: number }>(SUMMARY_SQL[group_by], [...range, limit])).rows;
          const totals = (await db.query<{ orders: number; units: number; revenue: number }>(SUMMARY_TOTALS_SQL, range)).rows[0];
          return { groups, totals: totals ?? { orders: 0, units: 0, revenue: 0 } };
        }, { readOnly: true }),
      );
      if (!result.ok) return result.error;

      const { groups, totals } = result.value;
      const groupsTotal = groups[0]?.all_groups ?? 0;
      const rows: Row[] = groups.map(({ all_groups: _count, ...row }) => row);

      const period = from || to ? ` (${from ?? "start"} to ${to ?? "latest"})` : "";
      const text =
        rows.length === 0
          ? `No sales${period}. If the company is new, its sales may not be loaded yet; try a wider date range.`
          : [
              `Sales by ${group_by}${period}: ${totals.orders} orders, ${totals.units} units, PKR ${totals.revenue} in all.`,
              `Showing ${rows.length} of ${groupsTotal} ${group_by === "month" ? "months" : `${group_by}s`}${rows.length < groupsTotal ? ` (raise limit, up to 24, or narrow the dates to see others)` : ""}:`,
              ...rows.map((r) => `- ${Object.values(r).map((v) => v ?? "none").join(" | ")}`),
            ].join("\n");

      return {
        content: [{ type: "text", text }],
        structuredContent: {
          group_by,
          from: from ?? null,
          to: to ?? null,
          totals,
          groups_shown: rows.length,
          groups_total: groupsTotal,
          rows,
        },
      };
    },
  );
}
