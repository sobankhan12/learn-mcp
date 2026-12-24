import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import copyDemoCompany from "../db/seed/copy-demo-company.sql?raw";
import { consumeDeadLetters, consumeImportBatch, type QueueMessage, retryDelaySeconds } from "../src/imports/consumer";
import type { ImportBatch } from "../src/imports/plan";
import { rpc } from "./helpers/mcp";
import { type Connection, signUpAndConnect } from "./helpers/oauth";
import { withOwnerDb } from "./helpers/owner-db";

/**
 * The queue consumers (step 12, prompt 5). The tests start real imports with
 * bulk_import_orders, catch the messages it sends, and hand them to the
 * consumer themselves, as Cloudflare would: once, twice, at the same time, or
 * after the starter lost their rights.
 */

const HEADER = "order_number,order_date,customer,product,quantity";

let ada: Connection; // admin of company A, with the demo sales data
let bea: Connection; // a second admin of A: removed or demoted mid-import
let bob: Connection; // admin of company B

beforeAll(async () => {
  ada = await signUpAndConnect();
  bea = await signUpAndConnect({ join: { orgId: ada.orgId, role: "admin" } });
  bob = await signUpAndConnect();
  await withOwnerDb(async (db) => {
    await db.query("BEGIN");
    await db.query("SELECT set_config('seed.target_org', $1, true)", [ada.orgId]);
    await db.query(copyDemoCompany);
    await db.query("COMMIT");
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Starts an import with the real tool and returns the messages it queued. */
async function startImport(c: Connection, ...lines: string[]): Promise<{ importId: string; messages: ImportBatch[] }> {
  const messages: ImportBatch[] = [];
  const spy = vi.spyOn(env.ORDER_IMPORTS, "sendBatch").mockImplementation(async (batch) => {
    for (const m of batch) messages.push(m.body as ImportBatch);
    return undefined as never;
  });
  const reply = await rpc(c.accessToken, "tools/call", { name: "bulk_import_orders", arguments: { csv: [HEADER, ...lines].join("\n") } }, "bulk_import_orders");
  spy.mockRestore();
  const result = reply.result as { isError?: boolean; structuredContent?: { import_id: string } };
  expect(result.isError, JSON.stringify(reply.result)).not.toBe(true);
  return { importId: result.structuredContent?.import_id ?? "", messages };
}

/** A queue message as the consumer sees it, with ack and retry watched. */
function message(body: unknown, attempts = 1) {
  const m = { id: crypto.randomUUID(), body, attempts, ack: vi.fn<() => void>(), retry: vi.fn<(options?: { delaySeconds?: number }) => void>() };
  return m satisfies QueueMessage;
}

const orderCount = (orgId: string, numbers: string[]) =>
  withOwnerDb(async (db) => (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND order_number = ANY($2)", [orgId, numbers])).rows[0]?.n, {
    tenant: orgId,
  });

const itemsOf = (orgId: string, importId: string) =>
  withOwnerDb(
    async (db) =>
      (
        await db.query<{ item: number; order_number: string; outcome: string; reason: string | null; order_id: string | null }>(
          "SELECT item, order_number, outcome, reason, order_id::text AS order_id FROM import_items WHERE org_id = $1 AND import_id = $2 ORDER BY item",
          [orgId, importId],
        )
      ).rows,
    { tenant: orgId },
  );

const importRow = (orgId: string, importId: string) =>
  withOwnerDb(async (db) => (await db.query("SELECT status, stop_reason FROM imports WHERE import_id = $1", [importId])).rows[0], { tenant: orgId });

describe("the import consumer", () => {
  it("saves each valid order through the tenant router and records failed ones with a reason", async () => {
    const { importId, messages } = await startImport(
      ada,
      "QC-1,2026-12-01,Lahore Mart,Sugar 1kg,3",
      "QC-1,2026-12-01,Lahore Mart,Cooking Oil 5L,1",
      "QC-2,,No Such Customer,Sugar 1kg,1",
      "QC-3,,Lahore Mart,No Such Product,1",
    );
    const m = message(messages[0]);
    expect(await consumeImportBatch([m], env)).toEqual(["acked"]);
    expect(m.ack).toHaveBeenCalledOnce();
    expect(m.retry).not.toHaveBeenCalled();

    const items = await itemsOf(ada.orgId, importId);
    expect(items.map((i) => [i.order_number, i.outcome])).toEqual([
      ["QC-1", "done"],
      ["QC-2", "failed"],
      ["QC-3", "failed"],
    ]);
    expect(items[0]?.order_id).toMatch(/^\d+$/);
    expect(items[1]?.reason).toMatch(/No customer "No Such Customer"/);
    expect(items[2]?.reason).toMatch(/No product "No Such Product"/);
    // The saved order has both lines, at today's list prices, as create_order would.
    const lines = await withOwnerDb(
      async (db) => (await db.query("SELECT count(*)::int AS n FROM order_items WHERE org_id = $1 AND order_id = $2::bigint", [ada.orgId, items[0]?.order_id])).rows[0]?.n,
      { tenant: ada.orgId },
    );
    expect(lines).toBe(2);
  });

  it("delivered twice, saves each order once (the second delivery skips settled items)", async () => {
    const { importId, messages } = await startImport(ada, "QD-1,,Lahore Mart,Sugar 1kg,1", "QD-2,,Karachi Foods,Sugar 1kg,2");
    await consumeImportBatch([message(messages[0])], env);
    const first = await itemsOf(ada.orgId, importId);
    const again = message(messages[0], 2);
    expect(await consumeImportBatch([again], env)).toEqual(["acked"]);
    expect(await orderCount(ada.orgId, ["QD-1", "QD-2"])).toBe(2);
    // Nothing about the items changed, and no "already exists" failure crept in.
    expect(await itemsOf(ada.orgId, importId)).toEqual(first);
    expect(first.every((i) => i.outcome === "done")).toBe(true);
  });

  it("delivered twice at the same moment, still saves each order once", async () => {
    const { importId, messages } = await startImport(ada, "QS-1,,Lahore Mart,Sugar 1kg,1", "QS-2,,Lahore Mart,Black Tea 900g,1", "QS-3,,Karachi Foods,Sugar 1kg,1");
    const outcomes = await Promise.all([consumeImportBatch([message(messages[0])], env), consumeImportBatch([message(messages[0])], env)]);
    expect(outcomes.flat()).toEqual(["acked", "acked"]);
    expect(await orderCount(ada.orgId, ["QS-1", "QS-2", "QS-3"])).toBe(3);
    expect((await itemsOf(ada.orgId, importId)).map((i) => i.outcome)).toEqual(["done", "done", "done"]);
  });

  it("an order number already in use fails that order, not the message", async () => {
    // QC-1 was saved by the first test; a second import can't reuse it.
    const { importId, messages } = await startImport(ada, "QC-1,,Lahore Mart,Sugar 1kg,1", "QU-1,,Lahore Mart,Sugar 1kg,1");
    await consumeImportBatch([message(messages[0])], env);
    const items = await itemsOf(ada.orgId, importId);
    expect(items.map((i) => [i.order_number, i.outcome])).toEqual([
      ["QC-1", "failed"],
      ["QU-1", "done"],
    ]);
    expect(items[0]?.reason).toMatch(/already exists/);
  });

  it("retries a message, with a growing delay, when the database can't be reached, and saves nothing until it can", async () => {
    const { importId, messages } = await startImport(ada, "QR-1,,Lahore Mart,Sugar 1kg,1");
    // Hyperdrive pointing nowhere: every connection fails, as in an outage.
    vi.spyOn(env.HYPERDRIVE, "connectionString", "get").mockReturnValue("postgresql://nobody:x@127.0.0.1:1/none");
    const failing = message(messages[0], 2);
    expect(await consumeImportBatch([failing], env)).toEqual(["retried"]);
    expect(failing.retry).toHaveBeenCalledWith({ delaySeconds: 60 });
    expect(failing.ack).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    expect(await itemsOf(ada.orgId, importId)).toEqual([]);

    // The next try works, and saves the order once.
    expect(await consumeImportBatch([message(messages[0], 3)], env)).toEqual(["acked"]);
    expect(await orderCount(ada.orgId, ["QR-1"])).toBe(1);
  });

  it("acks a message that doesn't match the schema, without touching anything", async () => {
    const m = message({ v: 1, importId: "not-a-uuid", items: [] });
    expect(await consumeImportBatch([m], env)).toEqual(["acked"]);
    expect(m.retry).not.toHaveBeenCalled();
  });

  it("drops a message whose envelope names another company than the import's", async () => {
    const { importId, messages } = await startImport(ada, "QF-9,,Lahore Mart,Sugar 1kg,1");
    const forged = { ...(messages[0] as ImportBatch), tenant: { orgId: bob.orgId, userId: bob.userId, requestId: crypto.randomUUID() } };
    expect(await consumeImportBatch([message(forged)], env)).toEqual(["acked"]);
    expect(await orderCount(ada.orgId, ["QF-9"])).toBe(0);
    expect(await orderCount(bob.orgId, ["QF-9"])).toBe(0);
    expect(await itemsOf(ada.orgId, importId)).toEqual([]);
    expect(await itemsOf(bob.orgId, importId)).toEqual([]);
  });

  it("stops the import when its starter was demoted, saving nothing and saying why", async () => {
    const { importId, messages } = await startImport(bea, "QM-1,,Lahore Mart,Sugar 1kg,1");
    await env.DB.prepare('UPDATE member SET role = ? WHERE "userId" = ? AND "organizationId" = ?').bind("member", bea.userId, ada.orgId).run();
    try {
      expect(await consumeImportBatch([message(messages[0])], env)).toEqual(["acked"]);
      expect(await orderCount(ada.orgId, ["QM-1"])).toBe(0);
      expect(await importRow(ada.orgId, importId)).toMatchObject({ status: "stopped", stop_reason: expect.stringMatching(/no longer an admin/) });
      expect(await itemsOf(ada.orgId, importId)).toEqual([expect.objectContaining({ order_number: "QM-1", outcome: "failed", reason: expect.stringMatching(/no longer an admin/) })]);
    } finally {
      await env.DB.prepare('UPDATE member SET role = ? WHERE "userId" = ? AND "organizationId" = ?').bind("admin", bea.userId, ada.orgId).run();
    }
  });

  it("stops the import when its starter was removed, also for the import's later messages", async () => {
    const lines = Array.from({ length: 60 }, (_, i) => `QX-${i + 1},,Lahore Mart,Sugar 1kg,1`);
    const { importId, messages } = await startImport(bea, ...lines);
    expect(messages).toHaveLength(2);
    await env.DB.prepare('DELETE FROM member WHERE "userId" = ? AND "organizationId" = ?').bind(bea.userId, ada.orgId).run();
    expect(await consumeImportBatch([message(messages[0]), message(messages[1])], env)).toEqual(["acked", "acked"]);
    expect(await orderCount(ada.orgId, lines.map((l) => l.split(",")[0] as string))).toBe(0);
    expect(await importRow(ada.orgId, importId)).toMatchObject({ status: "stopped", stop_reason: expect.stringMatching(/no longer a member/) });
    const items = await itemsOf(ada.orgId, importId);
    expect(items).toHaveLength(60);
    expect(items.every((i) => i.outcome === "failed" && /no longer a member/.test(i.reason ?? ""))).toBe(true);
  });
});

describe("the dead-letter consumer", () => {
  it("fails the orders of a message whose retries ran out, so the import finishes", async () => {
    const { importId, messages } = await startImport(ada, "QL-1,,Lahore Mart,Sugar 1kg,1", "QL-2,,Lahore Mart,Sugar 1kg,2");
    const dead = message(messages[0], 4);
    expect(await consumeDeadLetters([dead])).toEqual(["acked"]);
    const items = await itemsOf(ada.orgId, importId);
    expect(items.map((i) => i.outcome)).toEqual(["failed", "failed"]);
    expect(items[0]?.reason).toMatch(/after 4 tries/);
    expect(await orderCount(ada.orgId, ["QL-1", "QL-2"])).toBe(0);
  });

  it("leaves an order that an earlier try saved as done", async () => {
    const { importId, messages } = await startImport(ada, "QK-1,,Lahore Mart,Sugar 1kg,1");
    await consumeImportBatch([message(messages[0])], env);
    await consumeDeadLetters([message(messages[0], 4)]);
    expect((await itemsOf(ada.orgId, importId)).map((i) => i.outcome)).toEqual(["done"]);
  });
});

describe("retryDelaySeconds", () => {
  it("doubles from 30 seconds and stops at 10 minutes", () => {
    expect([1, 2, 3, 4, 10].map(retryDelaySeconds)).toEqual([30, 60, 120, 240, 600]);
  });
});
