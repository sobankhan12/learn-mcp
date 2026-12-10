import { env } from "cloudflare:workers";
import type { ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/tenant";
import { getTenant } from "../tenant/context";
import { tenantKey } from "../tenant/keys";

/**
 * A company's settings: read through a per-company Workers KV cache, written
 * to Neon (the source of truth) and then dropped from the cache.
 *
 * The cache key comes from tenantKey(), so it always starts with the caller's
 * company (org:<orgId>:settings): one company's cached settings can never be
 * served to another. Neon is reached through forTenant(), so row-level
 * security and the tenant router apply as for every other tool.
 */

export const currencySchema = z
  .string()
  .regex(/^[A-Z]{3}$/, "currency must be a three-letter ISO 4217 code in capitals, e.g. PKR, USD or AED.");
export const fiscalMonthSchema = z
  .number({ error: "fiscal_year_start_month must be a whole number from 1 (January) to 12 (December)." })
  .int("fiscal_year_start_month must be a whole number from 1 (January) to 12 (December).")
  .min(1, "fiscal_year_start_month must be from 1 (January) to 12 (December).")
  .max(12, "fiscal_year_start_month must be from 1 (January) to 12 (December).");
export const thresholdSchema = z
  .number({ error: "sales_threshold must be a number, e.g. 100000." })
  .min(0, "sales_threshold can't be negative.")
  .max(999_999_999_999, "sales_threshold is too large.")
  .refine((n) => Math.round(n * 100) === n * 100, "sales_threshold can have at most two decimal places.");

export const companySettingsSchema = z.object({
  currency: currencySchema.describe("The currency the company reports in (ISO 4217), e.g. PKR."),
  fiscal_year_start_month: fiscalMonthSchema.describe("The month the fiscal year starts: 1 = January ... 7 = July."),
  sales_threshold: thresholdSchema.describe("An order at or above this amount, in the company's currency, counts as a large sale."),
  updated_at: z.string().describe("When the settings last changed, ISO 8601 (UTC)."),
});
export type CompanySettings = z.infer<typeof companySettingsSchema>;

export type SettingsChange = Partial<Pick<CompanySettings, "currency" | "fiscal_year_start_month" | "sales_threshold">>;

/** How long a cached copy may be served. Updates delete it straight away. */
const CACHE_SECONDS = 300;

interface Row {
  currency: string;
  fiscal_year_start_month: number;
  sales_threshold: string;
  updated_at: Date;
}

const toSettings = (row: Row): CompanySettings => ({
  currency: row.currency,
  fiscal_year_start_month: Number(row.fiscal_year_start_month),
  sales_threshold: Number(row.sales_threshold),
  updated_at: new Date(row.updated_at).toISOString(),
});

const SELECT_SQL = `SELECT currency, fiscal_year_start_month, sales_threshold, updated_at
  FROM company_settings WHERE org_id = $1`;

/**
 * The caller's company's settings, or null if the company has none yet
 * (there is no shared default: lesson 19.11). Also says whether the answer
 * came from the cache, for the tests.
 */
export async function getCompanySettings(ctx: Pick<ServerContext, "http">): Promise<{ settings: CompanySettings | null; cached: boolean }> {
  const key = tenantKey(getTenant(ctx), "settings");

  // A cached copy is checked like any input: if it doesn't parse (an old
  // shape, a bad write), we ignore it and read Neon.
  const cached = companySettingsSchema.safeParse(await env.SETTINGS_CACHE.get(key, "json"));
  if (cached.success) return { settings: cached.data, cached: true };

  const row = await forTenant(ctx, async (db, { orgId }) => (await db.query<Row>(SELECT_SQL, [orgId])).rows[0], { readOnly: true });
  if (!row) return { settings: null, cached: false };

  const settings = toSettings(row);
  await env.SETTINGS_CACHE.put(key, JSON.stringify(settings), { expirationTtl: CACHE_SECONDS });
  return { settings, cached: false };
}

export type UpdateResult = { ok: true; settings: CompanySettings } | { ok: false; missing: string[] };

/**
 * Changes some or all settings in one transaction, then deletes the cached
 * copy, so the next read anywhere comes from Neon. A company with no settings
 * yet must set all three the first time. The caller's admin role is checked by
 * the tool, before this runs.
 */
export async function updateCompanySettings(ctx: Pick<ServerContext, "http">, change: SettingsChange): Promise<UpdateResult> {
  const tenant = getTenant(ctx);
  const result = await forTenant(ctx, async (db, { orgId }): Promise<UpdateResult> => {
    // FOR UPDATE: two admins changing different fields at once both land,
    // one after the other, instead of the second undoing the first.
    const current = (await db.query<Row>(`${SELECT_SQL} FOR UPDATE`, [orgId])).rows[0];
    const merged = {
      currency: change.currency ?? current?.currency,
      fiscal_year_start_month: change.fiscal_year_start_month ?? (current ? Number(current.fiscal_year_start_month) : undefined),
      sales_threshold: change.sales_threshold ?? (current ? Number(current.sales_threshold) : undefined),
    };
    const missing = Object.entries(merged)
      .filter(([, value]) => value === undefined)
      .map(([name]) => name);
    if (missing.length > 0) return { ok: false, missing };

    const row = (
      await db.query<Row>(
        `INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by, updated_at)
         VALUES ($1, $2, $3, $4, $5, now())
         ON CONFLICT (org_id) DO UPDATE
           SET currency = EXCLUDED.currency, fiscal_year_start_month = EXCLUDED.fiscal_year_start_month,
               sales_threshold = EXCLUDED.sales_threshold, updated_by = EXCLUDED.updated_by, updated_at = now()
         RETURNING currency, fiscal_year_start_month, sales_threshold, updated_at`,
        [orgId, merged.currency, merged.fiscal_year_start_month, merged.sales_threshold, tenant.userId],
      )
    ).rows[0] as Row;
    return { ok: true, settings: toSettings(row) };
  });

  // After the commit, never before: deleting first would let another request
  // re-cache the old row before our write lands.
  if (result.ok) await env.SETTINGS_CACHE.delete(tenantKey(tenant, "settings"));
  return result;
}
