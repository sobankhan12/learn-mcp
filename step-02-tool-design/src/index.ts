import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created once, when the Worker starts. The handler itself holds no request
// data: on every request it calls createServer() to build a fresh McpServer,
// so any copy of this Worker can answer any request.
const handler = createMcpHandler(createServer, { route: "/mcp" });

// Wrap the handler in fetch() rather than exporting it directly, because
// Wrangler treats a function default export as a WorkerEntrypoint class.
export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
