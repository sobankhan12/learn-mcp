import { beforeAll, describe, expect, it } from "vitest";
import { rpc } from "./helpers/mcp";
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

// alice: admin of her own company. bob: a member of alice's company.
// carol: admin of a different company.
let alice: Connection;
let bob: Connection;
let carol: Connection;

beforeAll(async () => {
  alice = await signUpAndConnect();
  bob = await signUpAndConnect({ join: { orgId: alice.orgId, role: "member" } });
  carol = await signUpAndConnect();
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
