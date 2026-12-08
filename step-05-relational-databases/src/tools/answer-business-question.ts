import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getCaller } from "../auth/caller";
import { withDb } from "../db/client";
import { QUESTION_NAMES, QUESTIONS } from "../sales/questions";
import { toolError, withStorage } from "./errors";

/** A calendar date the model can type, checked before it reaches SQL. */
const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Dates look like 2026-06-30 (year-month-day).")
  // Round-trip through Date, so 2026-02-30 (which Date would roll over to
  // 2 March) is refused instead of silently meaning another day.
  .refine((d) => {
    const parsed = new Date(`${d}T00:00:00Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === d;
  }, "That isn't a real calendar date.");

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
        "Use this for any question about revenue, orders, customers or products. If none of the ten fits, say so and offer the closest one; " +
        "this tool can't run other queries. To explain how the data is organised, use describe_schema instead.",
      inputSchema: z.strictObject({
        question: z
          .enum(QUESTION_NAMES, { error: `question must be one of: ${QUESTION_NAMES.join(", ")}.` })
          .describe("Which question to answer."),
        from: isoDate.optional().describe("First order date to include, e.g. 2026-01-01. Leave out for all history."),
        to: isoDate.optional().describe("Last order date to include, e.g. 2026-06-30. Leave out for up to the latest order."),
        limit: z
          .number({ error: "limit must be a whole number from 1 to 50." })
          .int("limit must be a whole number from 1 to 50.")
          .min(1, "limit must be at least 1.")
          .max(50, "limit can be at most 50.")
          .default(10)
          .describe("For ranked lists (top_products, best_customers, largest_orders, inactive_customers, slow_moving_products): how many rows, 1 to 50. Defaults to 10."),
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
      if (from && to && from > to) {
        return toolError(`from (${from}) is after to (${to}). Swap them, or leave one out.`);
      }
      const { orgId } = getCaller(ctx);
      const q = QUESTIONS[question];
      const params: unknown[] = [orgId, from ?? null, to ?? null];
      if (q.limited) params.push(limit);

      const result = await withStorage(`answer ${question}`, () =>
        withDb(async (db) => (await db.query<Record<string, string | number | null>>(q.sql, params)).rows),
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
