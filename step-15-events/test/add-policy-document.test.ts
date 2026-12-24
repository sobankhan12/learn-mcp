import { beforeAll, describe, expect, it } from "vitest";
import { MAX_DOCUMENT_CHARACTERS } from "../src/policy/split";
import { rpc } from "./helpers/mcp";
import { type Connection, signUpAndConnect } from "./helpers/oauth";
import { withOwnerDb } from "./helpers/owner-db";

// Step 8, prompt 6: add_policy_document, through the real MCP endpoint, with
// the test embedder (vitest.config.ts sets EMBEDDINGS=test).
//
//   admin   an admin of company A (signing up makes you admin of your own company)
//   member  a member of company A
//   other   an admin of company B, in the same shared database

let admin: Connection;
let member: Connection;
let other: Connection;

interface ToolResult {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
}

async function callTool(c: Connection, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const reply = await rpc(c.accessToken, "tools/call", { name, arguments: args }, name);
  expect(reply.error, `${name}`).toBeUndefined();
  return reply.result as unknown as ToolResult;
}

const VERSION_1 = `# Delivery terms
Owner: Operations lead.

1. Orders placed before 2 pm are delivered the next working day inside the city.
2. Deliveries outside the city take three to five working days.
3. Delivery is free for orders of PKR 20,000 or more.
`;

const VERSION_2 = `# Delivery terms
Owner: Operations lead.

1. Orders placed before 4 pm are delivered the next working day inside the city.
2. Delivery is free for orders of PKR 15,000 or more,
   and costs PKR 500 below that.
`;

/** Company A's rules for a document, in line order, read as the owner. */
const rulesOf = (orgId: string, documentId: string) =>
  withOwnerDb(
    async (db) =>
      (
        await db.query<{ line: number; content: string; embedding_model: string; version: number; updated_by: string }>(
          `SELECT p.line, p.content, p.embedding_model, d.version, d.updated_by
           FROM policy_passages p JOIN policy_documents d USING (org_id, document_id)
           WHERE p.org_id = $1 AND p.document_id = $2 ORDER BY p.line`,
          [orgId, documentId],
        )
      ).rows,
    { tenant: orgId },
  );

beforeAll(async () => {
  admin = await signUpAndConnect();
  member = await signUpAndConnect({ join: { orgId: admin.orgId, role: "member" } });
  other = await signUpAndConnect();
}, 240_000);

describe("add_policy_document", () => {
  it("adds a new document, one passage per rule, cited by line, and searchable", async () => {
    const result = await callTool(admin, "add_policy_document", { document_id: "delivery", text: VERSION_1 });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      document: "delivery",
      title: "Delivery terms",
      version: 1,
      change: "new",
      passages: 3,
      previous_passages: 0,
      lines: [4, 5, 6],
      model: "test-lexicon-v1",
    });
    const rules = await rulesOf(admin.orgId, "delivery");
    expect(rules.map((r) => r.line)).toEqual([4, 5, 6]);
    expect(rules[0]?.updated_by).toBe(admin.userId);

    const search = await callTool(admin, "search_sales_policy", { question: "Is delivery free for orders of PKR 20,000?" });
    expect((search.structuredContent?.passages as { title: string; line: number }[])[0]).toMatchObject({ title: "Delivery terms", line: 6 });
  });

  it("replaces the whole previous version in one go: old rules gone, version up", async () => {
    const result = await callTool(admin, "add_policy_document", { document_id: "delivery", text: VERSION_2 });
    expect(result.structuredContent).toMatchObject({ version: 2, change: "replaced", passages: 2, previous_passages: 3, lines: [4, 5] });
    const rules = await rulesOf(admin.orgId, "delivery");
    // The indented line joined rule 2, and rule 3 of version 1 is gone.
    expect(rules.map((r) => r.content)).toEqual([
      "Orders placed before 4 pm are delivered the next working day inside the city.",
      "Delivery is free for orders of PKR 15,000 or more, and costs PKR 500 below that.",
    ]);
    expect(rules.every((r) => r.version === 2)).toBe(true);

    const search = await callTool(admin, "search_sales_policy", { question: "How long do deliveries outside the city take?" });
    expect(JSON.stringify(search)).not.toContain("three to five working days");
  });

  it("sending the same text again changes nothing but re-embeds it (idempotent)", async () => {
    const result = await callTool(admin, "add_policy_document", { document_id: "delivery", text: VERSION_2 });
    expect(result.structuredContent).toMatchObject({ version: 2, change: "unchanged", passages: 2, previous_passages: 2 });
    expect((await rulesOf(admin.orgId, "delivery")).length).toBe(2);
  });

  it("refuses a member with a clear forbidden error, and changes nothing", async () => {
    const result = await callTool(member, "add_policy_document", { document_id: "delivery", text: VERSION_1 });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toMatch(/Forbidden \(403\): add_policy_document requires the admin role/);
    expect(result.structuredContent).toMatchObject({ error: "forbidden", requiredRole: "admin" });
    expect((await rulesOf(admin.orgId, "delivery")).map((r) => r.version)).toEqual([2, 2]);
  });

  it("refuses a document that is too large, saying the limit, and changes nothing", async () => {
    const big = `# Huge policy\n\n${Array.from({ length: 40 }, (_, i) => `${i + 1}. ${"Rule text. ".repeat(50)}`).join("\n")}`;
    expect(big.length).toBeGreaterThan(MAX_DOCUMENT_CHARACTERS);
    const result = await callTool(admin, "add_policy_document", { document_id: "huge", text: big });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toMatch(new RegExp(`wasn.t saved: .*the most allowed is ${MAX_DOCUMENT_CHARACTERS}`));
    expect(await rulesOf(admin.orgId, "huge")).toEqual([]);
  });

  it.each([
    ["too many rules", `# Long\n\n${Array.from({ length: 51 }, (_, i) => `${i + 1}. Rule.`).join("\n")}`, /51 rules; the most allowed is 50/],
    ["a rule that is too long", `# Wordy\n\n1. ${"word ".repeat(250)}`, /line 3 has \d+ characters; the most allowed is 1000/],
    ["no numbered rules", "# Prose\n\nJust a paragraph about discounts.", /no numbered rules/],
    ["no title", "1. A rule without a title.", /'# Title'/],
  ])("refuses a document with %s, with a message saying how to fix it", async (_label, text, message) => {
    const result = await callTool(admin, "add_policy_document", { document_id: "bad", text });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toMatch(message);
    expect(await rulesOf(admin.orgId, "bad")).toEqual([]);
  });

  it("refuses a far-too-large request and a bad document_id before any work", async () => {
    const huge = await rpc(admin.accessToken, "tools/call", { name: "add_policy_document", arguments: { document_id: "x", text: "x".repeat(100_001) } }, "add_policy_document");
    expect(JSON.stringify(huge)).toMatch(/far too large/);
    const badId = await rpc(admin.accessToken, "tools/call", { name: "add_policy_document", arguments: { document_id: "Delivery Terms!", text: VERSION_1 } }, "add_policy_document");
    expect(JSON.stringify(badId)).toMatch(/lowercase letters, digits and dashes/);
  });

  it("another company's admin with the same document_id writes only its own copy", async () => {
    const result = await callTool(other, "add_policy_document", { document_id: "delivery", text: VERSION_1 });
    expect(result.structuredContent).toMatchObject({ version: 1, change: "new", previous_passages: 0 });
    // Company A still has its own version 2, untouched.
    expect((await rulesOf(admin.orgId, "delivery")).map((r) => r.version)).toEqual([2, 2]);
    expect((await rulesOf(other.orgId, "delivery")).length).toBe(3);
  });

  it("has the right annotations: writes, replaces, idempotent, closed world", async () => {
    const tools = (await rpc(admin.accessToken, "tools/list", {})).result?.tools as { name: string; annotations?: Record<string, boolean> }[];
    expect(tools.find((t) => t.name === "add_policy_document")?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
  });
});
