# Step 01 notes

**Live MCP URL:** https://learn-mcp-step-01.soban-mcp.workers.dev/mcp

A stateless remote MCP server on Cloudflare Workers with two tools: `greet` (a greeting for a name) and `get_time` (the current time in an IANA time zone). Tested in claude.ai, Claude Desktop and ChatGPT (see `claude.png` and `chatgpt.png`).

## How it works

- `src/index.ts` creates the `createMcpHandler` once and serves it at `/mcp`. The handler holds no request data.
- `src/server.ts` is the factory: it builds a **new** `McpServer` for every request and registers the tools from `src/tools/`.
- Nothing is kept in memory between requests, so any copy of the Worker can answer any request.

## Run locally

```powershell
npm install
npm run dev
```

The server runs at `http://localhost:8787/mcp`. To try the tools, run `npx @modelcontextprotocol/inspector`, choose **Streamable HTTP** and paste that URL.

## Test

```powershell
npm test
npm run typecheck
```

- `npm test` runs Vitest inside the real Workers runtime (`@cloudflare/vitest-plugin`). `test/stateless.test.ts` sends 20 concurrent `greet` calls with different names and checks that each reply carries only its own name.
- `npm run typecheck` regenerates `worker-configuration.d.ts` with `wrangler types`, then type-checks `src/` and `test/`.

**Why a new server per request:** I tried sharing one module-level `McpServer`. Once calls overlapped (I added a 20 ms wait in `greet` to force it), the SDK refused the busy server and returned HTTP 500 errors. Callers' client details and, from step 4, their sign-in would also mix. Today `greet` returns instantly, so the test only catches a shared server once a tool awaits something.

## Deploy

```powershell
npx wrangler login
npm run deploy
```

- Log in once per machine, with the bootcamp Cloudflare account.
- The account needs a `workers.dev` subdomain (mine is `soban-mcp`). Registering one is a one-time step in the dashboard under **Workers & Pages**.
- `npm run deploy` publishes the Worker `learn-mcp-step-01`. Clients use the printed address **plus `/mcp`**.

## Connect a client

- **claude.ai / Claude Desktop:** Settings → Connectors → Add custom connector, paste the live URL, no auth.
- **ChatGPT:** Settings → Plugins (formerly developer mode) → Create, paste the live URL, no authentication, then add it to a chat with `@`.
- Test prompt: *Use the Stockroom step 01 connector to greet Ayesha.*

## Notes

- No secrets in this step. `.dev.vars.example` is a placeholder for later steps.
- `npm audit` flags `ws` inside Wrangler and Miniflare. Those are local dev tools only: `npm audit --omit=dev` finds 0 vulnerabilities, so nothing in the deployed Worker is affected.
