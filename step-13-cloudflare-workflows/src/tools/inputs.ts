import { z } from "zod";

/**
 * Input pieces several sales tools share, so the same field is checked, and
 * explained to the model, the same way in every tool.
 */

/** A calendar date the model can type, checked before it reaches SQL. */
export const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Dates look like 2026-06-30 (year-month-day).")
  // Round-trip through Date, so 2026-02-30 (which Date would roll over to
  // 2 March) is refused instead of silently meaning another day.
  .refine((d) => {
    const parsed = new Date(`${d}T00:00:00Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === d;
  }, "That isn't a real calendar date.");

export const fromDate = isoDate.optional().describe("First order date to include, e.g. 2026-01-01. Leave out for all history.");
export const toDate = isoDate.optional().describe("Last order date to include, e.g. 2026-06-30. Leave out for up to the latest order.");

/** The message for a range that ends before it starts, or null if it's fine. */
export function backwardsRange(from: string | undefined, to: string | undefined): string | null {
  return from && to && from > to ? `from (${from}) is after to (${to}). Swap them, or leave one out.` : null;
}

/** A whole number from 1 to max, with a default, and messages the model can act on. */
export function pageSize(max: number, fallback: number, what: string) {
  const message = `limit must be a whole number from 1 to ${max}.`;
  return z
    .number({ error: message })
    .int(message)
    .min(1, message)
    .max(max, message)
    .default(fallback)
    .describe(`${what}, 1 to ${max}. Defaults to ${fallback}.`);
}

/**
 * A name to search for, matched case-insensitively anywhere in the name
 * ("karachi" finds "Karachi Foods"). Trimmed, and short, so it can't become a
 * slow or huge query.
 */
export const nameSearch = (what: string) =>
  z
    .string()
    .trim()
    .min(2, `${what} must be at least 2 characters.`)
    .max(100, `${what} can be at most 100 characters.`)
    .optional();

/**
 * Turns user text into an ILIKE pattern that matches it anywhere. % and _
 * are wildcards in LIKE, so they are escaped: "50%" means the text "50%".
 * The result is still passed as a query parameter, never pasted into SQL.
 */
export function containsPattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}
