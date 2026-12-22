import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { mcpRequest, rpc } from "./helpers/mcp";
import { type Connection, signUpAndConnect } from "./helpers/oauth";

// Skills over MCP (step 10). The SDK answers skills/list and skills/get; these
// tests check what a client relies on, and what we decided ourselves: who sees
// the skill, how it may be cached, and that it matches the tools it uses.

const EXTENSION = "io.modelcontextprotocol/skills";
const REVIEW_URI = "skill://stockroom/monthly-sales-review/SKILL.md";

/**
 * The version we last released and the digest of its exact text. If you change
 * the skill, raise `version` in its frontmatter and update both values here.
 * Clients ask their users to approve a changed skill again, so a change should
 * be a decision, never an accident.
 */
const RELEASED = {
  version: "1.1.0",
  digest: "sha256:065747786d654a9f5e22f3de941cb42544ebdccb72013a5d3be686f520eb52ba",
};

interface Entry {
  uri: string;
  frontmatter: { name: string; description: string; metadata?: { version?: string } };
  resources: { uri: string; digest: string; size: number }[];
}

let alice: Connection;
let bob: Connection;

beforeAll(async () => {
  alice = await signUpAndConnect();
  bob = await signUpAndConnect();
});

async function listSkills(who: Connection): Promise<{ result: Record<string, unknown>; skills: Entry[] }> {
  const reply = await rpc(who.accessToken, "skills/list", {});
  expect(reply.error).toBeUndefined();
  return { result: reply.result!, skills: reply.result!.skills as Entry[] };
}

async function readText(who: Connection, uri: string): Promise<string> {
  const reply = await rpc(who.accessToken, "resources/read", { uri }, uri);
  expect(reply.error).toBeUndefined();
  return (reply.result!.contents as { text: string }[])[0]!.text;
}

async function sha256(text: string): Promise<{ digest: string; size: number }> {
  const bytes = new TextEncoder().encode(text);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return { digest: `sha256:${[...hash].map((b) => b.toString(16).padStart(2, "0")).join("")}`, size: bytes.length };
}

describe("serving the skill", () => {
  it("declares the skills extension in server/discover", async () => {
    const reply = await rpc(alice.accessToken, "server/discover", {});
    const capabilities = reply.result?.capabilities as { resources?: unknown; extensions?: Record<string, unknown> };
    expect(capabilities.resources).toBeDefined();
    expect(capabilities.extensions?.[EXTENSION]).toBeDefined();
  });

  it("lists the skill, and skills/get returns the same entry", async () => {
    const { skills } = await listSkills(alice);
    const listed = skills.find((s) => s.uri === REVIEW_URI);
    expect(listed?.frontmatter.name).toBe("monthly-sales-review");
    const got = await rpc(alice.accessToken, "skills/get", { uri: REVIEW_URI });
    expect(got.result?.skill).toEqual(listed);
  });

  it("serves every listed file with the digest and size the client will check", async () => {
    const { skills } = await listSkills(alice);
    for (const skill of skills) {
      expect(skill.resources.map((r) => r.uri)).toContain(skill.uri);
      for (const file of skill.resources) {
        expect(await sha256(await readText(alice, file.uri)), file.uri).toEqual({ digest: file.digest, size: file.size });
      }
    }
  });

  it("refuses a skill or a file it doesn't serve", async () => {
    for (const uri of ["skill://stockroom/not-a-skill/SKILL.md", "skill://elsewhere/monthly-sales-review/SKILL.md"]) {
      expect((await rpc(alice.accessToken, "skills/get", { uri })).error?.code, uri).toBe(-32602);
    }
    const missing = "skill://stockroom/monthly-sales-review/references/missing.md";
    expect((await rpc(alice.accessToken, "resources/read", { uri: missing }, missing)).error).toBeDefined();
  });
});

describe("what we decide", () => {
  it("serves nothing without a sign-in", async () => {
    for (const [method, params, name] of [
      ["skills/list", {}, undefined],
      ["skills/get", { uri: REVIEW_URI }, undefined],
      ["resources/read", { uri: REVIEW_URI }, REVIEW_URI],
    ] as const) {
      const response = await exports.default.fetch(mcpRequest(undefined, method, params, name));
      expect(response.status, method).toBe(401);
    }
  });

  it("gives every company the same shared skill, with no company in it", async () => {
    const [forAlice, forBob] = [await listSkills(alice), await listSkills(bob)];
    expect(forBob.skills).toEqual(forAlice.skills);
    const text = await readText(alice, REVIEW_URI);
    expect(await readText(bob, REVIEW_URI)).toBe(text);
    for (const id of [alice.orgId, alice.userId, bob.orgId, bob.userId]) expect(text).not.toContain(id);
  });

  it("marks the list, the entry and the file private and not to be kept", async () => {
    const replies = [
      await rpc(alice.accessToken, "skills/list", {}),
      await rpc(alice.accessToken, "skills/get", { uri: REVIEW_URI }),
      await rpc(alice.accessToken, "resources/read", { uri: REVIEW_URI }, REVIEW_URI),
    ];
    for (const { result } of replies) expect(result).toMatchObject({ cacheScope: "private", ttlMs: 0 });
  });
});

describe("the skill and its tools stay in step", () => {
  it("only names tools, inputs and fields that the server really has", async () => {
    const { tools } = (await rpc(alice.accessToken, "tools/list", {})).result as {
      tools: { name: string; inputSchema: unknown; outputSchema?: unknown }[];
    };
    const known = JSON.stringify(tools.map(({ name, inputSchema, outputSchema }) => ({ name, inputSchema, outputSchema })));
    // Words in backticks, such as `list_orders`, `limit: 10` and `next_cursor`.
    const named = [...(await readText(alice, REVIEW_URI)).matchAll(/`([a-z_]+)(?::[^`]*)?`/g)].map((m) => m[1]!);
    expect(named).toEqual(expect.arrayContaining(["get_sales_summary", "list_orders", "answer_business_question", "largest_orders", "get_company_settings"]));
    for (const word of new Set(named)) expect(known, `the skill names ${word}`).toContain(`"${word}"`);
  });

  it("has a new version number whenever its text changes", async () => {
    const entry = (await listSkills(alice)).skills.find((s) => s.uri === REVIEW_URI);
    expect({ version: entry?.frontmatter.metadata?.version, digest: entry?.resources[0]?.digest }).toEqual(RELEASED);
  });
});
