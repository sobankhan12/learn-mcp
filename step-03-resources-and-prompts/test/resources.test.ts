import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// Same request shape as notes.test.ts: no initialize handshake, every request
// carries its protocol version and client details in params._meta.
const PROTOCOL_VERSION = "2026-07-28";
let nextId = 1000;

const META = {
  "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
};

interface RpcReply {
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

function post(method: string, params: Record<string, unknown>, name?: string): Promise<Response> {
  return exports.default.fetch("http://example.com/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": method,
      ...(name ? { "mcp-name": name } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params: { ...params, _meta: META } }),
  });
}

/** One request, one reply (plain JSON or a one-event SSE stream). */
async function rpc(method: string, params: Record<string, unknown>, name?: string): Promise<RpcReply> {
  const response = await post(method, params, name);
  const body = await response.text();
  if (response.headers.get("content-type")?.includes("text/event-stream")) {
    const data = body.split("\n").find((line) => line.startsWith("data: "));
    if (!data) throw new Error(`No data line in SSE body: ${body}`);
    return JSON.parse(data.slice("data: ".length)) as RpcReply;
  }
  return JSON.parse(body) as RpcReply;
}

async function createNote(customer: string, text: string): Promise<string> {
  const reply = await rpc("tools/call", { name: "create_note", arguments: { customer, kind: "call", text } }, "create_note");
  return ((reply.result?.structuredContent as { note: { id: string } }).note).id;
}

describe("notes as note://{id} resources", () => {
  it("lists the template, then each note as a resource", async () => {
    const templates = await rpc("resources/templates/list", {});
    const list = templates.result?.resourceTemplates as { uriTemplate: string }[];
    expect(list.map((t) => t.uriTemplate)).toContain("note://{id}");

    const id = await createNote("Lahore Traders", "Asked for a 5% discount on bulk orders.");
    const listed = await rpc("resources/list", {});
    const resources = listed.result?.resources as { uri: string; title: string; mimeType: string }[];
    const entry = resources.find((r) => r.uri === `note://${id}`);
    expect(entry?.title).toContain("Lahore Traders");
    expect(entry?.mimeType).toBe("text/plain");
  });

  it("reads a note's text, marked private and uncached", async () => {
    const id = await createNote("Quetta Mart", "Wants delivery moved to Mondays.");
    // resources/read repeats the URI in the Mcp-Name header.
    const read = await rpc("resources/read", { uri: `note://${id}` }, `note://${id}`);
    const contents = read.result?.contents as { uri: string; text: string }[];
    expect(contents[0]?.uri).toBe(`note://${id}`);
    expect(contents[0]?.text).toContain("Customer: Quetta Mart");
    expect(contents[0]?.text).toContain("Wants delivery moved to Mondays.");
    expect(read.result?.cacheScope).toBe("private");
    expect(read.result?.ttlMs).toBe(0);
  });

  it("returns a not-found error, not empty contents, for a missing note", async () => {
    for (const uri of ["note://n_000000000000000", "note://not-an-id"]) {
      const read = await rpc("resources/read", { uri }, uri);
      expect(read.result).toBeUndefined();
      expect(read.error?.code).toBe(-32602);
    }
  });

  // The list_changed notification itself is checked by hand with two curl
  // commands against `npm run dev` instead: the test runner does not
  // let one test request read a stream another request writes to, so an
  // open subscriptions/listen stream can't be watched from here.
});
