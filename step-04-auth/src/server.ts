import { McpServer, type McpRequestContext } from "@modelcontextprotocol/server";
import { getCaller } from "./auth/caller";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerCreateNote } from "./tools/create-note";
import { registerDeleteNote } from "./tools/delete-note";
import { registerGetNote } from "./tools/get-note";
import { registerListNotes } from "./tools/list-notes";
import { registerSummarizeNotes } from "./prompts/summarize-notes";
import { registerNoteResources } from "./resources/notes";

/**
 * Builds a brand-new MCP server for a single request.
 *
 * createMcpHandler calls this on every request. Nothing created here outlives
 * the request, which is what keeps the server stateless. The notes live in
 * Workers KV (the NOTES binding), never in memory, and are reachable two
 * ways: as tools the model calls and as note://{id} resources.
 *
 * From step 4 every request has a verified caller (see src/auth/protect-mcp.ts).
 * Handlers read it with getCaller(ctx). The factory also receives it, for the
 * one handler the SDK calls without a context: resource ID completion.
 */
export function createServer(context?: McpRequestContext): McpServer {
  const caller = context?.authInfo ? getCaller({ http: { authInfo: context.authInfo } }) : undefined;

  const server = new McpServer(
    { name: "learn-mcp-step-04", version: "0.1.0" },
    {
      // resources/list now differs per user, so no shared cache may keep it
      // (resources/read already says so in its own cacheHint). This is also
      // the SDK's default; we set it so the intent is written down.
      cacheHints: { "resources/list": { ttlMs: 0, cacheScope: "private" } },
    },
  );

  registerListNotes(server);
  registerGetNote(server);
  registerCreateNote(server);
  registerDeleteNote(server);

  // Admin only: the role check is inside the tool, against the live role.
  registerListCompanyMembers(server);

  // The same notes, also as resources the app or user can attach.
  registerNoteResources(server, caller);

  // A ready-made task the user picks, built on the tools and resources above.
  registerSummarizeNotes(server);

  return server;
}
