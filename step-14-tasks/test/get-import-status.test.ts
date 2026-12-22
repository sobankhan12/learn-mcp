import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import copyDemoCompany from "../db/seed/copy-demo-company.sql?raw";
import { consumeImportBatch, type QueueMessage } from "../src/imports/consumer";
import type { ImportBatch } from "../src/imports/plan";
import { rpc } from "./helpers/mcp";
import { type Connection, signUpAndConnect } from "./helpers/oauth";
import { withOwnerDb } from "./helpers/owner-db";

/** get_import_status (step 12, prompt 6): the caller's own imports only, in a small answer. */

const HEADER = "order_number,order_date,customer,product,quantity";

let ada: Connection; // admin of company A
let cal: Connection; // another admin of A: may not see Ada's imports
let bob: Connection; // admin of company B

beforeAll(async () => {
  ada = await signUpAndConnect();
  cal = await signUpAndConnect({ join: { orgId: ada.orgId, role: "admin" } });
  bob = await signUpAndConnect();
  await withOwnerDb(async (db) => {
    await db.query("BEGIN");
    await db.query("SELECT set_config('seed.target_org', $1, true)", [ada.orgId]);
    await db.query(copyDemoCompany);
    await db.query("COMMIT");
  });
});

type Status = {
  import_id: string;
  state: string;
  finished: boolean;
  total: number;
  done: number;
  failed: number;
  pending: number;
  stop_reason: string | null;
  failures: { order_number: string; csv_lines: string; reason: string }[];
  more_failures: number;
  failure_reasons: { reason: string; orders: number }[];
};

async function callTool(c: Connection, name: string, args: Record<string, unknown>) {
  const reply = await rpc(c.accessToken, "tools/call", { name, arguments: args }, name);
  return reply.result as { isError?: boolean; content: { text: string }[]; structuredContent?: Record<string, unknown> };
}

/** Starts an import with the real tool, keeping the messages it queued. */
async function startImport(c: Connection, lines: string[]): Promise<{ importId: string; messages: ImportBatch[] }> {
  const messages: ImportBatch[] = [];
  const spy = vi.spyOn(env.ORDER_IMPORTS, "sendBatch").mockImplementation(async (batch) => {
    for (const m of batch) messages.push(m.body as ImportBatch);
    return undefined as never;
  });
  const result = await callTool(c, "bulk_import_orders", { csv: [HEADER, ...lines].join("\n") });
  spy.mockRestore();
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  return { importId: String(result.structuredContent?.import_id), messages };
}

const deliver = (body: ImportBatch) => {
  const m: QueueMessage = { id: crypto.randomUUID(), body, attempts: 1, ack: () => {}, retry: () => {} };
  return consumeImportBatch([m], env);
};

const status = async (c: Connection, args: Record<string, unknown> = {}) => {
  const result = await callTool(c, "get_import_status", args);
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  return { status: result.structuredContent as Status, text: result.content[0]?.text ?? "" };
};

describe("get_import_status", () => {
  it("says so when the user has no import yet", async () => {
    const result = await callTool(bob, "get_import_status", {});
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toMatch(/haven't started any bulk import/);
  });

  it("shows waiting orders before the consumer runs, then done and failed with reasons when it has", async () => {
    const { importId, messages } = await startImport(ada, ["GS-1,,Lahore Mart,Sugar 1kg,1", "GS-2,,Nobody At All,Sugar 1kg,1", "GS-3,2099-01-01,Lahore Mart,Sugar 1kg,1"]);
    // GS-3 failed the CSV checks straight away (a future date); the other two wait in the queue.
    const before = (await status(ada, { import_id: importId })).status;
    expect(before).toMatchObject({ import_id: importId, state: "running", finished: false, total: 3, done: 0, failed: 1, pending: 2 });

    await deliver(messages[0] as ImportBatch);
    const { status: after, text } = await status(ada, { import_id: importId });
    expect(after).toMatchObject({ state: "finished", finished: true, total: 3, done: 1, failed: 2, pending: 0, more_failures: 0, failure_reasons: [] });
    expect(after.failures.map((f) => f.order_number)).toEqual(["GS-2", "GS-3"]);
    expect(after.failures[0]?.reason).toMatch(/No customer "Nobody At All"/);
    expect(text).toMatch(/has finished\. 1 of 3 orders saved, 2 failed/);
  });

  it("returns the most recent import when no ID is given", async () => {
    const { importId } = await startImport(ada, ["GR-1,,Lahore Mart,Sugar 1kg,1"]);
    expect((await status(ada)).status).toMatchObject({ import_id: importId, state: "waiting", pending: 1 });
  });

  it("lists 10 failures and groups the rest by reason when many failed", async () => {
    const lines = Array.from({ length: 30 }, (_, i) => `GM-${i + 1},,${i % 3 === 0 ? "Lahore Mart" : "Ghost Customer"},${i % 3 === 0 ? "Ghost Product" : "Sugar 1kg"},1`);
    const { importId, messages } = await startImport(ada, lines);
    for (const m of messages) await deliver(m);
    const { status: s, text } = await status(ada, { import_id: importId });
    expect(s).toMatchObject({ finished: true, done: 0, failed: 30, more_failures: 20 });
    expect(s.failures).toHaveLength(10);
    expect(s.failure_reasons).toEqual([
      { reason: expect.stringMatching(/^No customer/), orders: 20 },
      { reason: expect.stringMatching(/^No product/), orders: 10 },
    ]);
    // Small whatever the import's size.
    expect(JSON.stringify(s).length).toBeLessThan(4000);
    expect(text.length).toBeLessThan(2500);
  });

  it("shows a stopped import and its reason", async () => {
    const { importId, messages } = await startImport(cal, ["GT-1,,Lahore Mart,Sugar 1kg,1"]);
    await env.DB.prepare('UPDATE member SET role = ? WHERE "userId" = ? AND "organizationId" = ?').bind("member", cal.userId, ada.orgId).run();
    try {
      await deliver(messages[0] as ImportBatch);
      const { status: s, text } = await status(cal, { import_id: importId });
      expect(s).toMatchObject({ state: "stopped", finished: true, failed: 1, stop_reason: expect.stringMatching(/no longer an admin/) });
      expect(text).toMatch(/was stopped/);
    } finally {
      await env.DB.prepare('UPDATE member SET role = ? WHERE "userId" = ? AND "organizationId" = ?').bind("admin", cal.userId, ada.orgId).run();
    }
  });

  it("never shows another person's import, in the same company or another one", async () => {
    const { importId } = await startImport(ada, ["GX-1,,Lahore Mart,Sugar 1kg,1"]);
    for (const other of [cal, bob]) {
      const result = await callTool(other, "get_import_status", { import_id: importId });
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toMatch(/No import .* was started by you in this company/);
      expect(JSON.stringify(result)).not.toContain("GX-1");
    }
    // A colleague's latest is their own, never Ada's.
    expect((await status(cal)).status.import_id).not.toBe(importId);
  });

  it("refuses an import_id that isn't a UUID", async () => {
    const result = await callTool(ada, "get_import_status", { import_id: "latest" });
    expect(result.isError).toBe(true);
  });
});
