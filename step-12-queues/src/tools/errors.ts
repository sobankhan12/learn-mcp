/**
 * Tool errors the model can act on.
 *
 * A tool never throws to report a problem. It returns a result with
 * isError: true and a message that says what went wrong and what to do next,
 * because the model reads that message and can retry, fix its input or tell
 * the user (book lesson 17.3). A thrown exception gives it nothing to work with.
 *
 * Invalid input is handled before our code runs: the MCP SDK checks each call
 * against the tool's Zod input schema and returns an isError result listing
 * the fields that failed, using the messages written in the schema.
 */

export interface ToolErrorResult {
  [key: string]: unknown;
  isError: true;
  content: { type: "text"; text: string }[];
}

export function toolError(text: string): ToolErrorResult {
  return { isError: true, content: [{ type: "text", text }] };
}

/**
 * The one "not found" message for a record a tool looks up by name or number
 * (lesson 19.10). Row-level security already makes another company's row look
 * missing; this makes the reply look the same too: no "exists, but not
 * yours", no other wording, and nothing about the row. Otherwise a caller
 * could learn which order numbers or customers another company has by trying
 * them. Every tool that looks something up uses this, never its own wording.
 */
export function notFound(kind: string, value: string): ToolErrorResult {
  return toolError(`No ${kind} "${value}" in your company. Check the spelling, or use list_orders or get_sales_summary to see what exists.`);
}

/**
 * What may be logged about a database error: its kind, never its contents.
 *
 * A Postgres error's message and detail can quote the data itself, for
 * example: Key (org_id, email)=(acme, ali@shop.pk) already exists. Logs are
 * kept and read by people who shouldn't see every company's rows, so we log
 * the error code (23505 = unique violation, 42501 = permission denied, ...)
 * and the table, column and constraint names, which come from our schema and
 * hold no row values.
 */
export function safeErrorSummary(error: unknown): Record<string, string> {
  if (typeof error !== "object" || error === null) return { kind: typeof error };
  const e = error as Record<string, unknown>;
  const summary: Record<string, string> = { kind: error instanceof Error ? error.name : "unknown" };
  for (const field of ["code", "severity", "table", "column", "constraint", "routine"] as const) {
    const value = e[field];
    if (typeof value === "string") summary[field] = value;
  }
  return summary;
}

/**
 * Runs a storage call (the Neon database, or D1 for the company directory)
 * and turns a failure (an outage, a dropped connection, a timeout) into a
 * recoverable error. Only a summary of the error (safeErrorSummary) is logged
 * for you to read in the Workers logs, and nothing of it reaches the model.
 */
export async function withStorage<T>(
  action: string,
  run: () => Promise<T>,
  store = "sales database",
): Promise<{ ok: true; value: T } | { ok: false; error: ToolErrorResult }> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    console.error(`The ${store} failed while trying to ${action}:`, JSON.stringify(safeErrorSummary(error)));
    return {
      ok: false,
      error: toolError(
        `The ${store} could not ${action} just now, so nothing was changed. ` +
          "This is usually temporary: try the same call again in a few seconds. If it keeps failing, tell the user the service is unavailable.",
      ),
    };
  }
}

/**
 * The 403-style result for a tool only admins may use, or null when the
 * caller is an admin. The role is the live one the tenant module read from
 * the membership table on this request, so a just-demoted admin is refused
 * on their very next call.
 *
 * A tool result with isError, not an HTTP 403: the request itself is fine,
 * only this action isn't allowed, and the model can read why and tell the user.
 */
export function adminOnly(role: string, tool: string, whatToDo: string): (ToolErrorResult & { structuredContent: Record<string, string> }) | null {
  if (role === "admin") return null;
  return {
    ...toolError(`Forbidden (403): ${tool} requires the admin role in your company, and your role is '${role}'. ${whatToDo}`),
    structuredContent: { error: "forbidden", requiredRole: "admin" },
  };
}
