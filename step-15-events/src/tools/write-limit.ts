import type { ServerContext } from "@modelcontextprotocol/server";
import { WRITE_LIMIT, WRITE_WINDOW_MS } from "../state/user-state";
import { userState } from "../state/user-state-stub";
import { getTenant } from "../tenant/context";
import { type ToolErrorResult, toolError } from "./errors";

/**
 * The per-user write rate limit (step 11, prompt 5): at most 20 write-tool
 * calls per user per minute, counted exactly in the user's UserState object.
 *
 * Every tool that changes something wraps its handler in withWriteLimit, so
 * the check runs first, before the role check and before any database work.
 * test/write-limit.test.ts reads src/tools/ and fails if a tool annotated
 * readOnlyHint: false doesn't use it.
 *
 * The count is per user (org:<orgId>:user:<userId>), not per connection or
 * chat, so opening more chats or reconnecting doesn't get around it. Read
 * tools aren't limited. Per-company plan limits come in step 20.
 */

/** The error a limited call gets: recoverable, saying exactly when to try again. */
export function rateLimited(retryAfterSeconds: number, retryAt: number): ToolErrorResult & { structuredContent: Record<string, unknown> } {
  const at = new Date(retryAt).toISOString();
  return {
    ...toolError(
      `Rate limit reached: you can make at most ${WRITE_LIMIT} changes a minute, so this call was not run and nothing was changed. ` +
        `Try the same call again in ${retryAfterSeconds} seconds (after ${at.slice(11, 19)} UTC). Reading tools still work meanwhile. ` +
        "Tell the user about the short wait rather than retrying straight away.",
    ),
    structuredContent: {
      error: "rate_limited",
      limit: WRITE_LIMIT,
      window_seconds: WRITE_WINDOW_MS / 1000,
      retry_after_seconds: retryAfterSeconds,
      retry_at: at,
    },
  };
}

/**
 * Checks the signed-in user's write limit. Returns null when the call may go
 * ahead (and counts it), or the error to return when it's over the limit.
 */
export async function checkWriteLimit(ctx: Pick<ServerContext, "http">): Promise<ToolErrorResult | null> {
  const { stub, owner } = userState(getTenant(ctx));
  const result = await stub.checkWriteLimit(owner);
  // A refused object would mean a naming bug: fail closed and change nothing.
  if ("refused" in result) return toolError(`${result.refused} Nothing was changed. Try again; if it keeps happening, tell the user.`);
  if (!result.allowed) return rateLimited(result.retryAfterSeconds, result.retryAt ?? Date.now());
  return null;
}

/**
 * Wraps a write tool's handler so the rate limit is checked first:
 *
 *   server.registerTool("create_order", {...}, withWriteLimit(async (args, ctx) => { ... }));
 */
export function withWriteLimit<A, R>(handler: (args: A, ctx: ServerContext) => Promise<R>): (args: A, ctx: ServerContext) => Promise<R | ToolErrorResult> {
  return async (args, ctx) => (await checkWriteLimit(ctx)) ?? handler(args, ctx);
}
