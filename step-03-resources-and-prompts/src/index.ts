import { createMcpHandler } from "agents/mcp/server";
import { connectNotifier } from "./notes/changes";
import { createServer } from "./server";

// Created once, when the Worker starts. The handler itself holds no request
// data: on every request it calls createServer() to build a fresh McpServer,
// so any copy of this Worker can answer any request.
const handler = createMcpHandler(createServer, { route: "/mcp" });

// Give the notes tools a way to announce changes through this handler's
// notify controls (see src/notes/changes.ts).
connectNotifier(handler.notify);

// Wrap the handler in fetch() rather than exporting it directly, because
// Wrangler treats a function default export as a WorkerEntrypoint class.
export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
