import { McpServer } from "@modelcontextprotocol/server";
import { registerAnswerBusinessQuestion } from "./tools/answer-business-question";
import { registerCompareDesigns } from "./tools/compare-designs";
import { registerDescribeSchema } from "./tools/describe-schema";
import { registerListCompanyMembers } from "./tools/list-company-members";

/**
 * Builds a brand-new MCP server for a single request.
 *
 * createMcpHandler calls this on every request. Nothing created here outlives
 * the request, which is what keeps the server stateless. Business data lives
 * in Neon Postgres (src/db/client.ts) and auth data in D1; nothing is kept in
 * memory between requests.
 *
 * From step 4 every request has a verified caller (see src/auth/protect-mcp.ts).
 * Handlers read it with getCaller(ctx).
 */
export function createServer(): McpServer {
  const server = new McpServer(
    { name: "learn-mcp-step-05", version: "0.1.0" },
    {
      // Answers depend on the caller's company, so no shared cache may keep
      // a list result. This is also the SDK's default; we set it so the
      // intent is written down.
      cacheHints: { "resources/list": { ttlMs: 0, cacheScope: "private" } },
    },
  );

  // Read-only sales tools over Neon. Each one runs only fixed SQL written in
  // src/sales/, scoped to the caller's company; the model never sends SQL.
  registerDescribeSchema(server);
  registerAnswerBusinessQuestion(server);
  registerCompareDesigns(server);

  // Admin only: the role check is inside the tool, against the live role.
  registerListCompanyMembers(server);

  return server;
}
