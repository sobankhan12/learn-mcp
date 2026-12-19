import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type ImportBatch, importBatchSchema } from "../src/imports/plan";
import { rpc } from "./helpers/mcp";
import { type Connection, signUpAndConnect } from "./helpers/oauth";
import { withOwnerDb } from "./helpers/owner-db";

/**
 * bulk_import_orders (step 12, prompt 4): the PRODUCER side. It records the
 * import in Neon and puts the orders on the queue. The consumer that saves
 * them comes in prompt 5, so here the queue's sendBatch is watched (and
 * sometimes made to fail) rather than consumed.
 */

interface ToolResult {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
}

const HEADER = "order_number,order_date,customer,product,quantity";

async function callTool(c: Connection, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const reply = await rpc(c.accessToken, "tools/call", { name, arguments: args }, name);
  expect(reply.error).toBeUndefined();
  return reply.result as unknown as ToolResult;
}
const textOf = (r: ToolResult) => r.content[0]?.text ?? "";

/** The messages sendBatch was given, while the spy is on. */
function watchQueue(): { sent: ImportBatch[]; spy: ReturnType<typeof vi.spyOn> } {
  const sent: ImportBatch[] = [];
  const spy = vi.spyOn(env.ORDER_IMPORTS, "sendBatch").mockImplementation(async (messages) => {
    for (const m of messages) sent.push(m.body as ImportBatch);
    return undefined as never;
  });
  return { sent, spy };
}

/** The import row and its items, read as the owner. */
const readImport = (orgId: string, importId: string) =>
  withOwnerDb(
    async (db) => ({
      run: (await db.query("SELECT org_id, started_by, status, total_items, total_lines, batches FROM imports WHERE import_id = $1", [importId])).rows[0],
      items: (await db.query("SELECT item, order_number, csv_lines, outcome, reason FROM import_items WHERE import_id = $1 ORDER BY item", [importId])).rows,
    }),
    { tenant: orgId },
  );

let ada: Connection; // admin of company A
let max: Connection; // member of company A

beforeAll(async () => {
  ada = await signUpAndConnect();
  max = await signUpAndConnect({ join: { orgId: ada.orgId, role: "member" } });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("bulk_import_orders", () => {
  it("is listed as a write that isn't destructive or idempotent", async () => {
    const reply = await rpc(ada.accessToken, "tools/list", {});
    const tool = (reply.result?.tools as { name: string; annotations?: Record<string, boolean> }[]).find((t) => t.name === "bulk_import_orders");
    expect(tool?.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
  });

  it("records the import, queues the orders in batches of 50 in the tenant envelope, and returns at once", async () => {
    const { sent } = watchQueue();
    const lines = Array.from({ length: 60 }, (_, i) => `IMP-${i + 1},2026-12-01,Lahore Mart,Sugar 1kg,${i + 1}`);
    // Order 61 fails the CSV checks; it is recorded now and never queued.
    const result = await callTool(ada, "bulk_import_orders", { csv: [HEADER, ...lines, "IMP-61,,Lahore Mart,Sugar 1kg,lots"].join("\n") });
    expect(result.isError).not.toBe(true);
    const out = result.structuredContent as { import_id: string; items: number; queued: number; failed_now: number; batches: number };
    expect(out).toMatchObject({ status: "queued", items: 61, lines: 61, queued: 60, failed_now: 1, batches: 2 });
    expect(textOf(result)).toContain("get_import_status");

    expect(sent.map((m) => m.items.length)).toEqual([50, 10]);
    for (const m of sent) {
      expect(importBatchSchema.safeParse(m).success).toBe(true);
      expect(m.importId).toBe(out.import_id);
      // The envelope names the caller's company and user, and no role.
      expect(m.tenant).toMatchObject({ orgId: ada.orgId, userId: ada.userId });
      expect(Object.keys(m.tenant).sort()).toEqual(["orgId", "requestId", "userId"]);
    }

    const { run, items } = await readImport(ada.orgId, out.import_id);
    expect(run).toMatchObject({ org_id: ada.orgId, started_by: ada.userId, status: "queued", total_items: 61, total_lines: 61, batches: 2 });
    expect(items).toEqual([expect.objectContaining({ item: 61, order_number: "IMP-61", csv_lines: "62", outcome: "failed" })]);
    expect(items[0]?.reason).toMatch(/quantity "lots"/);
  });

  it("refuses a CSV with the wrong header, recording and queueing nothing", async () => {
    const { spy } = watchQueue();
    const before = await withOwnerDb(async (db) => (await db.query("SELECT count(*)::int AS n FROM imports WHERE org_id = $1", [ada.orgId])).rows[0]?.n, {
      tenant: ada.orgId,
    });
    const result = await callTool(ada, "bulk_import_orders", { csv: "number,customer\n1,Lahore Mart" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(HEADER);
    expect(spy).not.toHaveBeenCalled();
    const after = await withOwnerDb(async (db) => (await db.query("SELECT count(*)::int AS n FROM imports WHERE org_id = $1", [ada.orgId])).rows[0]?.n, {
      tenant: ada.orgId,
    });
    expect(after).toBe(before);
  });

  it("is for admins only: a member is refused before anything is recorded", async () => {
    const { spy } = watchQueue();
    const result = await callTool(max, "bulk_import_orders", { csv: `${HEADER}\nM-1,,Lahore Mart,Sugar 1kg,1` });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ error: "forbidden", requiredRole: "admin" });
    expect(spy).not.toHaveBeenCalled();
  });

  it("marks the orders it couldn't queue as failed, so the import still finishes", async () => {
    vi.spyOn(env.ORDER_IMPORTS, "sendBatch").mockRejectedValue(new Error("queue unavailable"));
    const result = await callTool(ada, "bulk_import_orders", { csv: `${HEADER}\nQF-1,,Lahore Mart,Sugar 1kg,1\nQF-2,,Lahore Mart,Sugar 1kg,2` });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/only 0 of 2 orders could be queued/);
    const importId = /Import ([0-9a-f-]{36})/.exec(textOf(result))?.[1] ?? "";
    const { items } = await readImport(ada.orgId, importId);
    expect(items.map((i) => [i.order_number, i.outcome])).toEqual([
      ["QF-1", "failed"],
      ["QF-2", "failed"],
    ]);
    expect(items[0]?.reason).toMatch(/could not be queued/);
  });
});
