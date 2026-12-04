import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const PROTOCOL_VERSION = "2026-07-28";
let nextId = 2000;

interface RpcReply {
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

/** One request, one reply, with the 2026-07-28 headers and _meta. */
async function rpc(method: string, params: Record<string, unknown>, name?: string): Promise<RpcReply> {
  const response = await exports.default.fetch("http://example.com/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": method,
      ...(name ? { "mcp-name": name } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
        },
      },
    }),
  });
  const body = await response.text();
  if (response.headers.get("content-type")?.includes("text/event-stream")) {
    const data = body.split("\n").find((line) => line.startsWith("data: "));
    if (!data) throw new Error(`No data line in SSE body: ${body}`);
    return JSON.parse(data.slice("data: ".length)) as RpcReply;
  }
  return JSON.parse(body) as RpcReply;
}

/** The text of the first message prompts/get returns. */
async function promptText(args: Record<string, string>): Promise<string> {
  const reply = await rpc("prompts/get", { name: "summarize_notes", arguments: args }, "summarize_notes");
  expect(reply.error).toBeUndefined();
  const messages = reply.result?.messages as { role: string; content: { type: string; text: string } }[];
  expect(messages).toHaveLength(1);
  expect(messages[0]?.role).toBe("user");
  return messages[0]?.content.text ?? "";
}

describe("summarize_notes prompt", () => {
  it("is listed with one optional customer argument", async () => {
    const reply = await rpc("prompts/list", {});
    const prompts = reply.result?.prompts as { name: string; arguments?: { name: string; required?: boolean }[] }[];
    const prompt = prompts.find((p) => p.name === "summarize_notes");
    expect(prompt?.arguments).toEqual([expect.objectContaining({ name: "customer" })]);
    expect(prompt?.arguments?.[0]?.required).not.toBe(true);
  });

  it("tells the model to use the notes tools and resources", async () => {
    const text = await promptText({});
    expect(text).toContain("all of my account notes");
    for (const part of ["list_notes", "nextCursor", "get_note", "note://{id}", "cite the note ID"]) {
      expect(text).toContain(part);
    }
  });

  it("focuses on one customer when given, and treats an empty value as none", async () => {
    const focused = await promptText({ customer: "Karachi Foods" });
    expect(focused).toContain('"Karachi Foods"');
    expect(await promptText({ customer: "  " })).toContain("all of my account notes");
  });
});
