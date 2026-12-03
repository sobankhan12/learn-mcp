import { McpServer } from "@modelcontextprotocol/server";
import { registerGetTime } from "./tools/get-time";
import { registerGreet } from "./tools/greet";

/**
 * Builds a brand-new MCP server for a single request.
 *
 * createMcpHandler calls this on every request. Nothing created here outlives
 * the request, which is what keeps the server stateless. Anything that must
 * last between calls belongs in a store (KV, D1, Neon), never in memory.
 */
export function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-01", version: "0.1.0" });

  registerGreet(server);
  registerGetTime(server);

  return server;
}
