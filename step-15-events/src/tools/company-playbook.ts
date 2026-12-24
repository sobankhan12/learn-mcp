import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { LIMITS, productTermsSchema, signOffStepsSchema, targetSchema, updatePlaybook } from "../settings/playbook";
import { getTenant } from "../tenant/context";
import { adminOnly, withStorage } from "./errors";
import { withWriteLimit } from "./write-limit";

/** update_company_playbook: admins only. It edits the data the company-playbook skill quotes (src/skills/playbook.ts). */
export function registerCompanyPlaybook(server: McpServer): void {
  server.registerTool(
    "update_company_playbook",
    {
      title: "Update company playbook",
      description:
        "Change the signed-in user's company's sales playbook: its sales targets, product terms and sign-off steps, which the company-playbook " +
        "skill shows to everyone in the company. Admins only; a member gets a 'forbidden' error, so tell them an admin must make the change. " +
        "Send only the fields to change. product_terms and sign_off_steps replace the whole list, so include the items to keep; an empty list " +
        "clears it, and null clears a target. Confirm the new values with the user before calling.",
      inputSchema: z
        .strictObject({
          monthly_sales_target: targetSchema.nullable().optional().describe("Sales target for one month, in the company's currency, e.g. 750000. The first order that brings a month's sales to it sends the sales.threshold_reached event. null clears it."),
          yearly_sales_target: targetSchema.nullable().optional().describe("Sales target for one fiscal year, in the company's currency. null clears it."),
          product_terms: productTermsSchema
            .optional()
            .describe(
              `The company's own words for its products and packs, e.g. term 'oil', meaning 'Cooking Oil 5L'. At most ${LIMITS.items}; ` +
                `term up to ${LIMITS.term} characters, meaning up to ${LIMITS.meaning}, one line each.`,
            ),
          sign_off_steps: signOffStepsSchema
            .optional()
            .describe(`Who approves what before something is final, in order. At most ${LIMITS.items} steps of up to ${LIMITS.step} characters, one line each.`),
        })
        .refine(
          (v) => Object.values(v).some((field) => field !== undefined),
          "Send at least one of monthly_sales_target, yearly_sales_target, product_terms or sign_off_steps.",
        ),
      outputSchema: z.object({
        currency: z.string().nullable().describe("The company's currency from its settings; null if not set."),
        fiscal_year_start_month: z.number().nullable().describe("From the company's settings; null if not set."),
        monthly_sales_target: z.number().nullable(),
        yearly_sales_target: z.number().nullable(),
        product_terms: z.array(z.object({ term: z.string(), meaning: z.string() })),
        sign_off_steps: z.array(z.string()),
      }),
      // It overwrites the previous values, so it is not merely additive.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    withWriteLimit(async (change, ctx) => {
      const forbidden = adminOnly(getTenant(ctx).role, "update_company_playbook", "Ask one of your company's admins to change the playbook.");
      if (forbidden) return forbidden;

      const result = await withStorage("save the company's playbook", () => updatePlaybook(ctx, change));
      if (!result.ok) return result.error;
      const p = result.value;
      const target = (n: number | null) => (n === null ? "not set" : `${n.toLocaleString("en-US")}${p.currency ? ` ${p.currency}` : ""}`);
      const text =
        `Saved. Monthly target: ${target(p.monthly_sales_target)}. Yearly target: ${target(p.yearly_sales_target)}. ` +
        `Product terms: ${p.product_terms.length}. Sign-off steps: ${p.sign_off_steps.length}.` +
        (p.currency ? "" : " The company has no currency set yet: an admin can set it with update_company_settings.");
      return { content: [{ type: "text", text }], structuredContent: { ...p } };
    }),
  );
}
