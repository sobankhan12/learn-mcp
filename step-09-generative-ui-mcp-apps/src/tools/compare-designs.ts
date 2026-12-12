import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/tenant";
import { COMPARISON_NAMES, COMPARISONS, diff, type KeyValue } from "../sales/comparisons";
import { withStorage } from "./errors";

const row = z.object({ key: z.string(), value: z.string() });

/**
 * compare_designs: asks one question of the old flat spreadsheet and of the
 * normalized tables, for the caller's company, and lists where they disagree
 * and why. A teaching tool: it shows the anomalies normalization removes.
 */
export function registerCompareDesigns(server: McpServer): void {
  server.registerTool(
    "compare_designs",
    {
      title: "Compare the flat and normalized designs",
      description:
        "Run one question against both the company's old flat sales spreadsheet (one row per order line, customer and product details repeated) " +
        "and the normalized tables (customers, categories, products, orders, order_items), and report where the answers differ and why. " +
        "Use it when the user asks why the old spreadsheet gave wrong or inconsistent answers (a customer with two cities, odd categories, wrong totals), " +
        "or wants to see what normalizing the data fixed. Comparisons:\n" +
        COMPARISON_NAMES.map((name) => `- ${name}: ${COMPARISONS[name].summary}`).join("\n") +
        "\nFor real business answers use answer_business_question, which reads only the normalized tables.",
      inputSchema: z.strictObject({
        comparison: z
          .enum(COMPARISON_NAMES, { error: `comparison must be one of: ${COMPARISON_NAMES.join(", ")}.` })
          .describe("Which question to ask of both designs."),
      }),
      outputSchema: z.object({
        comparison: z.enum(COMPARISON_NAMES),
        summary: z.string(),
        flat: z.array(row).describe("The flat spreadsheet's answer."),
        normalized: z.array(row).describe("The normalized tables' answer."),
        differences: z
          .array(z.object({ key: z.string(), flat: z.string().nullable(), normalized: z.string().nullable() }))
          .describe("Every key where the two answers differ; null means that side has no such key."),
        explanation: z.string().describe("Which anomaly causes the differences."),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ comparison }, ctx) => {
      const c = COMPARISONS[comparison];

      const result = await withStorage(`compare ${comparison}`, () =>
        forTenant(
          ctx,
          async (db, { orgId }) => ({
            flat: (await db.query<KeyValue>(c.flatSql, [orgId])).rows,
            normalized: (await db.query<KeyValue>(c.normalizedSql, [orgId])).rows,
          }),
          { readOnly: true },
        ),
      );
      if (!result.ok) return result.error;
      const { flat, normalized } = result.value;

      const noFlatData = flat.length === 0 || (comparison === "totals" && flat[0]?.value === "0");
      if (noFlatData) {
        const text =
          "This company has no flat spreadsheet to compare with, so there's nothing to contrast. " +
          "The sample spreadsheet is loaded with the demo data; an admin can copy it into this company with the seed script.";
        return {
          content: [{ type: "text", text }],
          structuredContent: { comparison, summary: c.summary, flat, normalized, differences: [], explanation: text },
        };
      }

      const differences = diff(flat, normalized);
      const text =
        `${c.summary} ${differences.length === 0 ? "Both designs agree." : `${differences.length} difference(s):`}\n` +
        differences.map((d) => `- ${d.key}: flat says ${d.flat ?? "(missing)"}, normalized says ${d.normalized ?? "(missing)"}`).join("\n") +
        `\nWhy: ${c.explanation}`;

      return {
        content: [{ type: "text", text }],
        structuredContent: { comparison, summary: c.summary, flat, normalized, differences, explanation: c.explanation },
      };
    },
  );
}
