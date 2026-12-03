import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// The 2026-07-28 protocol has no initialize handshake: every request carries
// its protocol version and client details in params._meta, and repeats the
// method (and tool name) in headers so gateways can route without parsing.
const PROTOCOL_VERSION = "2026-07-28";

function callGreet(name: string, id: number): Promise<Response> {
  return exports.default.fetch("http://example.com/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": "tools/call",
      "mcp-name": "greet",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name: "greet",
        arguments: { name },
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
        },
      },
    }),
  });
}

/** Shape of the parts of a tools/call reply this test reads. */
interface GreetReply {
  id: number;
  result?: {
    isError?: boolean;
    content: { type: string; text: string }[];
    structuredContent?: { greeting: string };
  };
  error?: { message: string };
}

/** The server may answer with plain JSON or a one-event SSE stream; accept both. */
async function readReply(response: Response): Promise<GreetReply> {
  const body = await response.text();
  if (response.headers.get("content-type")?.includes("text/event-stream")) {
    const data = body.split("\n").find((line) => line.startsWith("data: "));
    if (!data) throw new Error(`No data line in SSE body: ${body}`);
    return JSON.parse(data.slice("data: ".length)) as GreetReply;
  }
  return JSON.parse(body) as GreetReply;
}

describe("stateless MCP server", () => {
  it("answers 20 concurrent greet calls, each with its own name", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Learner-${i + 1}`);

    // Fire every request before awaiting any, so they overlap in the runtime.
    const responses = await Promise.all(names.map((name, i) => callGreet(name, i + 1)));
    const replies = await Promise.all(responses.map(readReply));

    replies.forEach((reply, i) => {
      const name = names[i]!;
      expect(responses[i]!.status).toBe(200);
      expect(reply.error).toBeUndefined();
      expect(reply.id).toBe(i + 1);
      expect(reply.result?.isError).not.toBe(true);

      const expected = `Hello, ${name}! Welcome to Stockroom's MCP server.`;
      expect(reply.result?.structuredContent?.greeting).toBe(expected);
      expect(reply.result?.content[0]?.text).toBe(expected);

      // No other learner's name may leak into this reply.
      for (const other of names) {
        if (other !== name) expect(JSON.stringify(reply.result)).not.toContain(`${other}!`);
      }
    });
  });
});
