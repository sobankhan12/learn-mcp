import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  companySettingsSchema,
  currencySchema,
  fiscalMonthSchema,
  getCompanySettings,
  thresholdSchema,
  updateCompanySettings,
} from "../settings/settings";
import { getTenant } from "../tenant/context";
import { adminOnly, toolError, withStorage } from "./errors";
import { withWriteLimit } from "./write-limit";

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

function describe(s: z.infer<typeof companySettingsSchema>): string {
  return (
    `Currency: ${s.currency}. Fiscal year starts in ${MONTHS[s.fiscal_year_start_month - 1]} (month ${s.fiscal_year_start_month}). ` +
    `Large-sale threshold: ${s.sales_threshold.toLocaleString("en-US", { minimumFractionDigits: 2 })} ${s.currency}. ` +
    `Last changed ${s.updated_at.slice(0, 10)}.`
  );
}

/** get_company_settings: any member. update_company_settings: admins only. */
export function registerCompanySettings(server: McpServer): void {
  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "The signed-in user's company settings: the currency it reports in, the month its fiscal year starts, and the amount at or above which an order counts as a large sale. " +
        "Use these instead of guessing a currency or a fiscal year. Any member may read them.",
      inputSchema: z.strictObject({}),
      outputSchema: companySettingsSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (_args, ctx) => {
      const result = await withStorage("read the company's settings", () => getCompanySettings(ctx));
      if (!result.ok) return result.error;
      const { settings } = result.value;
      if (!settings) {
        // No shared default (book lesson 19.11): a made-up currency or
        // fiscal year would give wrong answers that look right.
        return toolError(
          "Your company has no settings yet. An admin can set them with update_company_settings " +
            "(currency, fiscal_year_start_month and sales_threshold, all three the first time). Until then, don't assume a currency or fiscal year.",
        );
      }
      return { content: [{ type: "text", text: describe(settings) }], structuredContent: settings };
    },
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings",
      description:
        "Change the signed-in user's company settings. Admins only; a member gets a 'forbidden' error, so tell them an admin must make the change. " +
        "Send only the fields to change. If the company has no settings yet, send all three. Confirm the new values with the user before calling.",
      inputSchema: z
        .strictObject({
          currency: currencySchema.optional().describe("Three-letter ISO 4217 code, e.g. PKR, USD or AED."),
          fiscal_year_start_month: fiscalMonthSchema.optional().describe("1 = January ... 7 = July ... 12 = December."),
          sales_threshold: thresholdSchema.optional().describe("Amount in the company's currency, e.g. 100000. Orders at or above it count as large sales."),
        })
        .refine((v) => Object.keys(v).length > 0, "Send at least one of currency, fiscal_year_start_month or sales_threshold."),
      outputSchema: companySettingsSchema,
      // It overwrites the previous values, so it is not merely additive.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    withWriteLimit(async (change, ctx) => {
      const forbidden = adminOnly(getTenant(ctx).role, "update_company_settings", "Ask one of your company's admins to change the settings.");
      if (forbidden) return forbidden;

      const result = await withStorage("save the company's settings", () => updateCompanySettings(ctx, change));
      if (!result.ok) return result.error;
      if (!result.value.ok) {
        return toolError(
          `Your company has no settings yet, so all three are needed the first time. Missing: ${result.value.missing.join(", ")}. Nothing was saved.`,
        );
      }
      const settings = result.value.settings;
      return { content: [{ type: "text", text: `Saved. ${describe(settings)}` }], structuredContent: settings };
    }),
  );
}
