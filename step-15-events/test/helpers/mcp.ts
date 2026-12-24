import { exports } from "cloudflare:workers";
import { MCP_URL } from "./oauth";

/**
 * One MCP request, as a 2026-07-28 client sends it: no initialize handshake,
 * the protocol version and client details in params._meta, and the method
 * (and tool or prompt name) repeated in headers so gateways can route it.
 */
const PROTOCOL_VERSION = "2026-07-28";
let nextId = 1;

export interface RpcReply {
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: Record<string, unknown> };
}

type Fetcher = (request: Request) => Promise<Response>;

export function mcpRequest(
  token: string | undefined,
  method: string,
  params: Record<string, unknown>,
  name?: string,
): Request {
  return new Request(MCP_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      // A real client always sends Host; the MCP handler checks it.
      host: new URL(MCP_URL).host,
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": method,
      ...(name ? { "mcp-name": name } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
      method,
      params: {
        ...params,
        // A test can add to the envelope (for example, client capabilities
        // that declare the Tasks extension) by passing its own params._meta.
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
          ...(params._meta as Record<string, unknown> | undefined),
        },
      },
    }),
  });
}

/** Reads a reply that is plain JSON or a one-event SSE stream. */
export async function readReply(response: Response): Promise<RpcReply> {
  const body = await response.text();
  if (response.headers.get("content-type")?.includes("text/event-stream")) {
    const data = body.split("\n").find((line) => line.startsWith("data: "));
    if (!data) throw new Error(`No data line in SSE body: ${body}`);
    return JSON.parse(data.slice("data: ".length)) as RpcReply;
  }
  return JSON.parse(body) as RpcReply;
}

/** Sends one request with a token to the Worker (or another fetcher) and reads the reply. */
export async function rpc(
  token: string,
  method: string,
  params: Record<string, unknown>,
  name?: string,
  fetcher: Fetcher = (request) => exports.default.fetch(request),
): Promise<RpcReply> {
  const response = await fetcher(mcpRequest(token, method, params, name));
  if (response.status !== 200) {
    throw new Error(`MCP request failed: HTTP ${response.status} ${await response.text()}`);
  }
  return readReply(response);
}
