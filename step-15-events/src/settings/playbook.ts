import type { ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/tenant";
import { getTenant } from "../tenant/context";

/**
 * A company's playbook settings: its sales targets, product terms and sign-off
 * steps, stored as plain data in Neon (migration 0013).
 *
 * src/skills/playbook.ts turns them into the company-playbook skill. Unlike
 * the currency settings next door, these are never cached in KV: a copy up to
 * a minute old could make skills/list promise one digest and resources/read
 * return another text, and the client would rightly refuse the file.
 */

export const LIMITS = { items: 10, term: 60, meaning: 200, step: 200 } as const;

/**
 * One line of ordinary text. Line breaks, control characters and invisible
 * formatting characters are refused: they could hide text from the admin who
 * reads the playbook, or make it look like a new section. The two joiners
 * (U+200C, U+200D) stay allowed, because Urdu and Persian spelling needs them.
 */
const ONE_LINE = /^(?:[^\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}]|[‌‍])*$/u;

const line = (what: string, max: number) =>
  z
    .string()
    .trim()
    .min(1, `${what} can't be empty.`)
    .max(max, `${what} can be at most ${max} characters.`)
    // A check in code rather than a schema pattern: clients read patterns
    // without the "u" flag, where \p{...} means something else.
    .refine((text) => ONE_LINE.test(text), `${what} must be one line of plain text, with no line breaks or hidden characters.`);

export const targetSchema = z
  .number({ error: "A sales target must be a number, e.g. 750000." })
  .positive("A sales target must be more than 0. Send null to clear it.")
  .max(999_999_999_999, "That sales target is too large.")
  .refine((n) => Math.round(n * 100) === n * 100, "A sales target can have at most two decimal places.");

export const productTermsSchema = z
  .array(z.strictObject({ term: line("term", LIMITS.term), meaning: line("meaning", LIMITS.meaning) }))
  .max(LIMITS.items, `product_terms can have at most ${LIMITS.items} items.`);

export const signOffStepsSchema = z
  .array(line("A sign-off step", LIMITS.step))
  .max(LIMITS.items, `sign_off_steps can have at most ${LIMITS.items} items.`);

export interface Playbook {
  monthly_sales_target: number | null;
  yearly_sales_target: number | null;
  product_terms: { term: string; meaning: string }[];
  sign_off_steps: string[];
}

/** The fields to change; a field left out keeps its value. A list replaces the whole list. */
export type PlaybookChange = { [K in keyof Playbook]?: Playbook[K] | undefined };

/** A playbook plus the two company settings that give its targets their meaning. */
export interface PlaybookWithSettings extends Playbook {
  /** null when the company hasn't set one: never guessed (book lesson 19.11). */
  currency: string | null;
  fiscal_year_start_month: number | null;
}

interface Row {
  monthly_sales_target: string | null;
  yearly_sales_target: string | null;
  product_terms: { term: string; meaning: string }[];
  sign_off_steps: string[];
  currency: string | null;
  fiscal_year_start_month: number | null;
}

/** The caller's company's playbook, with $1 = the company from the token. */
export const PLAYBOOK_SQL = `
  SELECT p.monthly_sales_target, p.yearly_sales_target, p.product_terms, p.sign_off_steps,
         s.currency, s.fiscal_year_start_month
  FROM company_playbooks p
  LEFT JOIN company_settings s ON s.org_id = p.org_id
  WHERE p.org_id = $1`;

/**
 * The same fields for reading, starting from the company itself, so a company
 * that has saved no playbook (or only its settings) still gets one row. The
 * update keeps PLAYBOOK_SQL: Postgres can't lock the optional side of a join.
 */
export const PLAYBOOK_READ_SQL = `
  SELECT p.monthly_sales_target, p.yearly_sales_target,
         coalesce(p.product_terms, '[]'::jsonb) AS product_terms, coalesce(p.sign_off_steps, '[]'::jsonb) AS sign_off_steps,
         s.currency, s.fiscal_year_start_month
  FROM (SELECT $1::text AS org_id) c
  LEFT JOIN company_playbooks p ON p.org_id = c.org_id
  LEFT JOIN company_settings s ON s.org_id = c.org_id`;

const numberOrNull = (value: string | number | null) => (value === null ? null : Number(value));

/** Fields in a fixed order, whatever order Postgres keeps them in, so the same settings always give the same skill text. */
const toPlaybook = (row: Row): PlaybookWithSettings => ({
  currency: row.currency,
  fiscal_year_start_month: numberOrNull(row.fiscal_year_start_month),
  monthly_sales_target: numberOrNull(row.monthly_sales_target),
  yearly_sales_target: numberOrNull(row.yearly_sales_target),
  product_terms: row.product_terms.map(({ term, meaning }) => ({ term, meaning })),
  sign_off_steps: [...row.sign_off_steps],
});

/**
 * The caller's company's playbook. A company that has set nothing gets one
 * with every value null or empty, which the skill tells the model to report
 * as "not set": the skill is listed from the first connection, because some
 * clients list skills only once (NOTES.md). Takes no company: it comes from
 * the verified token.
 */
export async function getPlaybook(ctx: Pick<ServerContext, "http">): Promise<PlaybookWithSettings> {
  const row = await forTenant(ctx, async (db, { orgId }) => (await db.query<Row>(PLAYBOOK_READ_SQL, [orgId])).rows[0], { readOnly: true });
  return toPlaybook(row as Row);
}

/** Changes some or all of the caller's company's playbook. The tool checks the admin role before this runs. */
export async function updatePlaybook(ctx: Pick<ServerContext, "http">, change: PlaybookChange): Promise<PlaybookWithSettings> {
  const { userId } = getTenant(ctx);
  return forTenant(ctx, async (db, { orgId }) => {
    // Make sure the row exists, then lock it, so two admins changing
    // different fields at once both land instead of one undoing the other.
    await db.query("INSERT INTO company_playbooks (org_id, updated_by) VALUES ($1, $2) ON CONFLICT (org_id) DO NOTHING", [orgId, userId]);
    const current = toPlaybook((await db.query<Row>(`${PLAYBOOK_SQL} FOR UPDATE OF p`, [orgId])).rows[0] as Row);
    const next: PlaybookWithSettings = {
      ...current,
      // undefined = not sent, so keep it; null = sent on purpose, to clear it.
      monthly_sales_target: change.monthly_sales_target === undefined ? current.monthly_sales_target : change.monthly_sales_target,
      yearly_sales_target: change.yearly_sales_target === undefined ? current.yearly_sales_target : change.yearly_sales_target,
      product_terms: change.product_terms ?? current.product_terms,
      sign_off_steps: change.sign_off_steps ?? current.sign_off_steps,
    };
    await db.query(
      `UPDATE company_playbooks
       SET monthly_sales_target = $2, yearly_sales_target = $3, product_terms = $4::jsonb, sign_off_steps = $5::jsonb,
           updated_by = $6, updated_at = now()
       WHERE org_id = $1`,
      [orgId, next.monthly_sales_target, next.yearly_sales_target, JSON.stringify(next.product_terms), JSON.stringify(next.sign_off_steps), userId],
    );
    return next;
  });
}
