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
 * Runs a storage call (the Neon database, or D1 for the company directory)
 * and turns a failure (an outage, a dropped connection, a timeout) into a
 * recoverable error. The real error is
 * logged for you to read in the Workers logs, but not sent to the model,
 * since it may contain internal details.
 */
export async function withStorage<T>(
  action: string,
  run: () => Promise<T>,
  store = "sales database",
): Promise<{ ok: true; value: T } | { ok: false; error: ToolErrorResult }> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    console.error(`The ${store} failed while trying to ${action}:`, error);
    return {
      ok: false,
      error: toolError(
        `The ${store} could not ${action} just now, so nothing was changed. ` +
          "This is usually temporary: try the same call again in a few seconds. If it keeps failing, tell the user the service is unavailable.",
      ),
    };
  }
}
