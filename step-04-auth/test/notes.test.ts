import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { rpc } from "./helpers/mcp";
import { signUpAndConnect } from "./helpers/oauth";

/** Shape of the parts of a tools/call reply these tests read. */
interface ToolReply {
  result?: {
    isError?: boolean;
    content: { type: string; text: string }[];
    structuredContent?: Record<string, unknown>;
  };
  error?: { message: string };
}

// /mcp needs a token now: sign up and connect once, through the real OAuth flow.
let token: string;
beforeAll(async () => {
  token = (await signUpAndConnect()).accessToken;
});

/** Calls one tool in its own HTTP request, exactly as a client would. */
async function callTool(name: string, args: Record<string, unknown>): Promise<ToolReply> {
  return (await rpc(token, "tools/call", { name, arguments: args }, name)) as ToolReply;
}

interface StoredNote {
  id: string;
  customer: string;
  kind: string;
  text: string;
}

describe("notes tools on Workers KV", () => {
  it("keeps a note across separate requests: create, list, get, delete", async () => {
    // Each call below is its own request with a brand-new McpServer, so the
    // note can only be found again if it was stored in KV, not in memory.
    const created = await callTool("create_note", {
      customer: "Karachi Foods",
      kind: "call",
      text: "Spoke to Ali; wants a price list by Friday.",
    });
    expect(created.result?.isError).not.toBe(true);
    const note = (created.result?.structuredContent as { note: StoredNote }).note;
    expect(note.id).toMatch(/^n_[0-9a-z]{15}$/);

    const listed = await callTool("list_notes", {});
    const page = listed.result?.structuredContent as { notes: { id: string }[]; nextCursor: string | null };
    expect(page.notes.map((n) => n.id)).toContain(note.id);

    const fetched = await callTool("get_note", { id: note.id });
    expect((fetched.result?.structuredContent as { note: StoredNote }).note).toEqual(note);

    const deleted = await callTool("delete_note", { id: note.id });
    expect(deleted.result?.structuredContent).toEqual({ id: note.id, deleted: true });

    const gone = await callTool("get_note", { id: note.id });
    expect(gone.result?.isError).toBe(true);
    expect(gone.result?.content[0]?.text).toContain("list_notes");
  });

  it("pages through notes with a cursor", async () => {
    for (let i = 1; i <= 3; i++) {
      await callTool("create_note", { customer: `Customer ${i}`, kind: "other", text: `Note ${i}` });
    }
    const first = (await callTool("list_notes", { limit: 2 })).result?.structuredContent as {
      notes: unknown[];
      nextCursor: string | null;
    };
    expect(first.notes).toHaveLength(2);
    expect(first.nextCursor).not.toBeNull();

    const second = (await callTool("list_notes", { limit: 2, cursor: first.nextCursor })).result
      ?.structuredContent as { notes: unknown[] };
    expect(second.notes.length).toBeGreaterThanOrEqual(1);
  });

  it("explains invalid input so the model can fix it", async () => {
    const cases: [string, Record<string, unknown>, string[]][] = [
      ["create_note", { customer: "Karachi Foods", kind: "lunch", text: "Hi" }, ["kind must be one of", "'other'"]],
      ["create_note", { customer: "Karachi Foods", kind: "call" }, ["text is required"]],
      ["create_note", { customer: "   ", kind: "call", text: "Hi" }, ["customer can't be empty"]],
      ["create_note", { customer: "K", kind: "call", text: "x".repeat(2001) }, ["2,000 characters", "split it"]],
      ["get_note", { id: "note-1" }, ["looks like 'n_'"]],
      ["list_notes", { limit: 500 }, ["at most 50", "cursor"]],
    ];
    for (const [tool, args, expected] of cases) {
      const reply = await callTool(tool, args);
      // A tool error (isError), not a thrown exception or a protocol error.
      expect(reply.error).toBeUndefined();
      expect(reply.result?.isError).toBe(true);
      for (const part of expected) expect(reply.result?.content[0]?.text).toContain(part);
    }
  });

  it("says what to do when a note isn't found", async () => {
    for (const tool of ["get_note", "delete_note"]) {
      const reply = await callTool(tool, { id: "n_000000000000000" });
      expect(reply.result?.isError).toBe(true);
      expect(reply.result?.content[0]?.text).toContain("Call list_notes");
    }
  });

  it("turns a storage failure into a retryable error instead of throwing", async () => {
    const failure = new Error("KV PUT failed: 429 Too Many Requests (internal detail)");
    const put = vi.spyOn(env.NOTES, "put").mockRejectedValueOnce(failure);
    vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const reply = await callTool("create_note", { customer: "Karachi Foods", kind: "call", text: "Hi" });
      expect(reply.error).toBeUndefined();
      expect(reply.result?.isError).toBe(true);
      const text = reply.result?.content[0]?.text ?? "";
      expect(text).toContain("nothing was changed");
      expect(text).toContain("try the same call again");
      // Internal error details stay in the logs, not in what the model sees.
      expect(text).not.toContain("429");
    } finally {
      put.mockRestore();
      vi.restoreAllMocks();
    }
  });

  it("tells the model to restart when a cursor goes nowhere", async () => {
    const reply = await callTool("list_notes", { cursor: "not-a-real-cursor" });
    expect(reply.result?.content[0]?.text).toContain("without a cursor");
  });
});
