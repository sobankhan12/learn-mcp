import { runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { type UserState, WRITE_LIMIT } from "../src/state/user-state";
import { userState } from "../src/state/user-state-stub";
import { rpc } from "./helpers/mcp";
import { type Connection, signUpAndConnect } from "./helpers/oauth";

/**
 * The per-user write rate limit (step 11, prompt 5): at most 20 write-tool
 * calls per user per minute, counted exactly in the user's UserState object.
 */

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

const run = crypto.randomUUID().slice(0, 8);

/** Moves every counted call back by ms, as if that much time had passed. */
async function age(stub: DurableObjectStub<UserState>, ms: number): Promise<void> {
  await runInDurableObject(stub, async (_instance: UserState, state) => {
    state.storage.sql.exec("UPDATE write_calls SET at = at - ?", ms);
  });
}

describe("UserState.checkWriteLimit", () => {
  it("lets exactly 20 of 30 truly simultaneous calls through", async () => {
    const { stub, owner } = userState({ orgId: `org-${run}`, userId: "burst" });
    // All 30 are sent at once; the object runs them one at a time.
    const results = await Promise.all(Array.from({ length: 30 }, () => stub.checkWriteLimit(owner)));
    const allowed = results.filter((r) => "allowed" in r && r.allowed);
    const refused = results.filter((r) => "allowed" in r && !r.allowed);
    expect(allowed).toHaveLength(WRITE_LIMIT);
    expect(refused).toHaveLength(10);
    for (const r of refused) {
      if (!("allowed" in r)) throw new Error("refused by owner check");
      expect(r.retryAfterSeconds).toBeGreaterThanOrEqual(1);
      expect(r.retryAfterSeconds).toBeLessThanOrEqual(60);
    }
  });

  it("refills as calls get older than a minute (a sliding window)", async () => {
    const { stub, owner } = userState({ orgId: `org-${run}`, userId: "slide" });
    for (let i = 0; i < WRITE_LIMIT; i++) await stub.checkWriteLimit(owner);
    expect(await stub.checkWriteLimit(owner)).toMatchObject({ allowed: false });

    // 59 seconds later the calls are still inside the minute: still refused,
    // and the wait is about one second.
    await age(stub, 59_000);
    const almost = await stub.checkWriteLimit(owner);
    expect(almost).toMatchObject({ allowed: false });
    if ("retryAfterSeconds" in almost) expect(almost.retryAfterSeconds).toBeLessThanOrEqual(2);

    // Past the minute, they no longer count.
    await age(stub, 2_000);
    expect(await stub.checkWriteLimit(owner)).toMatchObject({ allowed: true, remaining: WRITE_LIMIT - 1 });
  });

  it("doesn't count refused calls, so retrying early doesn't push the wait out", async () => {
    const { stub, owner } = userState({ orgId: `org-${run}`, userId: "early" });
    for (let i = 0; i < WRITE_LIMIT; i++) await stub.checkWriteLimit(owner);
    for (let i = 0; i < 5; i++) await stub.checkWriteLimit(owner);
    await age(stub, 61_000);
    expect(await stub.checkWriteLimit(owner)).toMatchObject({ allowed: true, remaining: WRITE_LIMIT - 1 });
  });

  it("counts each user separately, and each company separately for the same user ID", async () => {
    const a = userState({ orgId: `orgA-${run}`, userId: "same" });
    const b = userState({ orgId: `orgB-${run}`, userId: "same" });
    for (let i = 0; i < WRITE_LIMIT; i++) await a.stub.checkWriteLimit(a.owner);
    expect(await a.stub.checkWriteLimit(a.owner)).toMatchObject({ allowed: false });
    expect(await b.stub.checkWriteLimit(b.owner)).toMatchObject({ allowed: true });
  });
});

describe("write tools", () => {
  let alice: Connection;
  let bob: Connection;

  beforeAll(async () => {
    alice = await signUpAndConnect();
    bob = await signUpAndConnect();
  });

  it("refuse the 21st write in a minute with a clear, recoverable error, and leave reads alone", async () => {
    // 20 writes (clear_draft is the cheapest write tool).
    for (let i = 0; i < WRITE_LIMIT; i++) {
      expect((await callTool(alice, "clear_draft")).isError, `write ${i + 1}`).not.toBe(true);
    }

    // The 21st, through a different write tool: refused before it runs.
    const limited = await callTool(alice, "add_to_draft", { lines: [{ product: "Sugar 1kg", quantity: 1 }] });
    expect(limited.isError).toBe(true);
    expect(limited.content[0]?.text).toMatch(/at most 20 changes a minute.*Try the same call again in \d+ seconds/s);
    expect(limited.structuredContent).toMatchObject({ error: "rate_limited", limit: 20, window_seconds: 60 });
    const wait = limited.structuredContent?.retry_after_seconds as number;
    expect(wait).toBeGreaterThanOrEqual(1);
    expect(wait).toBeLessThanOrEqual(60);

    // An admin-only write is refused by the limit too, before the role check.
    const settings = await callTool(alice, "update_company_settings", { currency: "PKR" });
    expect(settings.structuredContent).toMatchObject({ error: "rate_limited" });

    // Reading still works.
    expect((await callTool(alice, "view_draft")).isError).not.toBe(true);
    // Another user isn't affected.
    expect((await callTool(bob, "clear_draft")).isError).not.toBe(true);
  });
});

describe("every write tool checks the limit first", () => {
  // The source of every tool, read at build time (as test/query-org-filter.test.ts does).
  const sources = import.meta.glob("../src/tools/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

  it("wraps the handler of each tool annotated readOnlyHint: false in withWriteLimit", () => {
    const missing: string[] = [];
    let writeTools = 0;
    for (const [file, source] of Object.entries(sources)) {
      // write-limit.ts only shows an example in a comment.
      if (file.endsWith("/write-limit.ts")) continue;
      // One block per registerTool call, or registerAppTool(server, ...) for a tool with a widget.
      for (const block of source.split(/server\.registerTool\(|registerAppTool\(\s*server,/).slice(1)) {
        const name = /"([a-z_]+)"/.exec(block)?.[1] ?? "?";
        // A tool with no readOnlyHint is a write tool too (the spec's default is false).
        const readOnly = /readOnlyHint:\s*true/.test(block.split("async (")[0] ?? "");
        if (readOnly) continue;
        writeTools++;
        if (!/withWriteLimit\(async \(/.test(block)) missing.push(`${name} (${file})`);
      }
    }
    expect(writeTools, "the server should have its 14 write tools").toBe(14);
    expect(missing, "wrap these handlers in withWriteLimit").toEqual([]);
  });
});
