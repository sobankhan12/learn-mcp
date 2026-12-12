import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/tenant";
import { QUESTION_NAMES, QUESTIONS } from "../sales/questions";
import { toolError, withStorage } from "./errors";
import { backwardsRange, fromDate, pageSize, toDate } from "./inputs";

const cell = z.union([z.string(), z.number(), z.null()]);

/**
 * answer_business_question: one of ten fixed, reviewed queries over the
 * caller's own company. The model chooses the question and the date range;
 * the SQL and the company are ours.
 */
export function registerAnswerBusinessQuestion(server: McpServer): void {
  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answer a common sales question about the signed-in user's company from its sales database (orders, customers, products). " +
        "Pick the question that matches what the user asked:\n" +
        QUESTION_NAMES.map((name) => `- ${name}: ${QUESTIONS[name].summary}`).join("\n") +
        "\nOptionally limit it to a date range with from and to (inclusive). Money is in Pakistani rupees (PKR). " +
        "Use this for a specific question from the list above. For totals, trends or rankings by month, product or customer, prefer " +
        "get_sales_summary, which shows a chart; to see individual orders, prefer list_orders, which shows a table. If none fits, say so and offer the closest one; " +
        "this tool can't run other queries. To explain how the data is organised, use describe_schema instead.",
      inputSchema: z.strictObject({
        question: z
          .enum(QUESTION_NAMES, { error: `question must be one of: ${QUESTION_NAMES.join(", ")}.` })
          .describe("Which question to answer."),
        from: fromDate,
        to: toDate,
        limit: pageSize(50, 10, "For ranked lists (top_products, best_customers, largest_orders, inactive_customers, slow_moving_products): how many rows"),
      }),
      outputSchema: z.object({
        question: z.enum(QUESTION_NAMES),
        summary: z.string().describe("What the rows answer."),
        from: z.string().nullable(),
        to: z.string().nullable(),
        rows: z.array(z.record(z.string(), cell)).describe("The answer, one object per row. Money is PKR."),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ question, from, to, limit }, ctx) => {
      const backwards = backwardsRange(from, to);
      if (backwards) return toolError(backwards);
      const q = QUESTIONS[question];

      const result = await withStorage(`answer ${question}`, () =>
        forTenant(
          ctx,
          async (db, { orgId }) => {
            const params: unknown[] = [orgId, from ?? null, to ?? null];
            if (q.limited) params.push(limit);
            return (await db.query<Record<string, string | number | null>>(q.sql, params)).rows;
          },
          { readOnly: true },
        ),
      );
      if (!result.ok) return result.error;
      const rows = result.value;

      const period = from || to ? ` (${from ?? "start"} to ${to ?? "latest"})` : "";
      const text =
        rows.length === 0
          ? `No sales data for ${question}${period}. If the company is new, its sales may not be loaded yet; try a wider date range or ask an admin to load the data.`
          : `${q.summary}${period}\n` + rows.map((r) => `- ${Object.values(r).map((v) => v ?? "none").join(" | ")}`).join("\n");

      return {
        content: [{ type: "text", text }],
        structuredContent: { question, summary: q.summary, from: from ?? null, to: to ?? null, rows },
      };
    },
  );
}
