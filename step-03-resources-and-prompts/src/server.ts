import { McpServer } from "@modelcontextprotocol/server";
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
 */
export function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-03", version: "0.1.0" });

  registerListNotes(server);
  registerGetNote(server);
  registerCreateNote(server);
  registerDeleteNote(server);

  // The same notes, also as resources the app or user can attach.
  registerNoteResources(server);

  // A ready-made task the user picks, built on the tools and resources above.
  registerSummarizeNotes(server);

  return server;
}
