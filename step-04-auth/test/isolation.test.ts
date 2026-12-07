import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { type RpcReply, rpc } from "./helpers/mcp";
import { type Connection, signUpAndConnect } from "./helpers/oauth";

interface ToolResult {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
}

async function callTool(c: Connection, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const reply = await rpc(c.accessToken, "tools/call", { name, arguments: args }, name);
  expect(reply.error).toBeUndefined();
  return reply.result as unknown as ToolResult;
}

function readResource(c: Connection, uri: string): Promise<RpcReply> {
  return rpc(c.accessToken, "resources/read", { uri }, uri);
}

// alice: admin of her own company. bob: a member of alice's company.
// carol: admin of a different company.
let alice: Connection;
let bob: Connection;
let carol: Connection;
let aliceNoteId: string;

beforeAll(async () => {
  alice = await signUpAndConnect();
  bob = await signUpAndConnect({ join: { orgId: alice.orgId, role: "member" } });
  carol = await signUpAndConnect();

  const created = await callTool(alice, "create_note", {
    customer: "Karachi Foods",
    kind: "call",
    text: "Private: discount agreed at 12%.",
  });
  aliceNoteId = (created.structuredContent as { note: { id: string } }).note.id;
});

describe("notes are private to the user who wrote them", () => {
  it("are stored under org:<orgId>:user:<userId>:note:<noteId>", async () => {
    expect(bob.orgId).toBe(alice.orgId);
    const key = `org:${alice.orgId}:user:${alice.userId}:note:${aliceNoteId}`;
    expect(await env.NOTES.get(key)).not.toBeNull();
    // Nothing is left under the old, unscoped key.
    expect(await env.NOTES.get(`note:${aliceNoteId}`)).toBeNull();
  });

  it("the owner can still read and list their note", async () => {
    expect((await callTool(alice, "get_note", { id: aliceNoteId })).isError).not.toBe(true);
    const page = (await callTool(alice, "list_notes")).structuredContent as { notes: { id: string }[] };
    expect(page.notes.map((n) => n.id)).toContain(aliceNoteId);
  });

  for (const [who, other] of [
    ["a colleague in the same company", () => bob],
    ["a user in another company", () => carol],
  ] as const) {
    it(`${who} can't get, list, delete or read it, and sees only "not found"`, async () => {
      const intruder = other();

      const got = await callTool(intruder, "get_note", { id: aliceNoteId });
      expect(got.isError).toBe(true);
      expect(got.content[0]?.text).toContain(`No note has the ID '${aliceNoteId}'`);

      const listed = (await callTool(intruder, "list_notes")).structuredContent as { notes: { id: string }[] };
      expect(listed.notes.map((n) => n.id)).not.toContain(aliceNoteId);

      const deleted = await callTool(intruder, "delete_note", { id: aliceNoteId });
      expect(deleted.isError).toBe(true);
      expect(deleted.content[0]?.text).toContain("nothing was deleted");

      const read = await readResource(intruder, `note://${aliceNoteId}`);
      expect(read.result).toBeUndefined();
      expect(read.error?.message).toContain("No note exists");

      const resources = await rpc(intruder.accessToken, "resources/list", {});
      const uris = (resources.result?.resources as { uri: string }[]).map((r) => r.uri);
      expect(uris).not.toContain(`note://${aliceNoteId}`);

      // The same "not found" a made-up ID gets: nothing reveals that it exists.
      const madeUp = await callTool(intruder, "get_note", { id: "n_000000000000000" });
      expect(got.content[0]?.text).toBe(madeUp.content[0]?.text.replace("n_000000000000000", aliceNoteId));

      // And the note is still there for its owner.
      expect((await callTool(alice, "get_note", { id: aliceNoteId })).isError).not.toBe(true);
    });
  }

  it("marks the resource list as private to the caller", async () => {
    const resources = await rpc(alice.accessToken, "resources/list", {});
    expect(resources.result?.cacheScope).toBe("private");
  });
});

describe("list_company_members is for admins only", () => {
  it("refuses a member with a clear forbidden error", async () => {
    const result = await callTool(bob, "list_company_members");
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("Forbidden (403)");
    expect(result.content[0]?.text).toContain("admin role");
    expect(result.structuredContent).toEqual({ error: "forbidden", requiredRole: "admin" });
  });

  it("lists an admin's own company only", async () => {
    const result = await callTool(alice, "list_company_members");
    expect(result.isError).not.toBe(true);
    const page = result.structuredContent as { members: { userId: string; role: string }[]; nextOffset: number | null };
    expect(page.members.map((m) => [m.userId, m.role])).toEqual([
      [alice.userId, "admin"],
      [bob.userId, "member"],
    ]);
    expect(page.nextOffset).toBeNull();

    const carolsPage = (await callTool(carol, "list_company_members")).structuredContent as {
      members: { userId: string }[];
    };
    expect(carolsPage.members.map((m) => m.userId)).toEqual([carol.userId]);
  });

  it("pages through members", async () => {
    const first = (await callTool(alice, "list_company_members", { limit: 1 })).structuredContent as {
      members: unknown[];
      nextOffset: number | null;
    };
    expect(first.members).toHaveLength(1);
    expect(first.nextOffset).toBe(1);
    const second = (await callTool(alice, "list_company_members", { limit: 1, offset: 1 })).structuredContent as {
      members: unknown[];
      nextOffset: number | null;
    };
    expect(second.members).toHaveLength(1);
    expect(second.nextOffset).toBeNull();
  });
});
