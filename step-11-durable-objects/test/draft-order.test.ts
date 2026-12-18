import { beforeAll, describe, expect, it } from "vitest";
import copyDemoCompany from "../db/seed/copy-demo-company.sql?raw";
import { userState } from "../src/state/user-state-stub";
import { rpc } from "./helpers/mcp";
import { type Connection, signUpAndConnect } from "./helpers/oauth";
import { withOwnerDb } from "./helpers/owner-db";

/**
 * The draft order tools (step 11, prompt 4): a draft kept in the user's
 * UserState object, saved to Neon by submit_draft with create_order's logic.
 */

interface ToolResult {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
}

interface DraftOut {
  customer: string | null;
  order_date: string | null;
  lines: { product: string; quantity: number; unit_price: number | null; line_total: number | null }[];
  estimated_total: number | null;
  ready_to_submit: boolean;
}

async function callTool(c: Connection, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const reply = await rpc(c.accessToken, "tools/call", { name, arguments: args }, name);
  expect(reply.error).toBeUndefined();
  return reply.result as unknown as ToolResult;
}

const textOf = (r: ToolResult) => r.content[0]?.text ?? "";
const draftOf = (r: ToolResult) => r.structuredContent as unknown as DraftOut;

/** How many orders with this number the company has, read as the owner. */
const countOrders = (orgId: string, orderNumber: string) =>
  withOwnerDb(
    async (db) => (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND order_number = $2", [orgId, orderNumber])).rows[0]?.n,
    { tenant: orgId },
  );

let alice: Connection;
let carol: Connection;

beforeAll(async () => {
  alice = await signUpAndConnect();
  carol = await signUpAndConnect();
  await withOwnerDb(async (db) => {
    await db.query("BEGIN");
    await db.query("SELECT set_config('seed.target_org', $1, true)", [alice.orgId]);
    await db.query(copyDemoCompany);
    await db.query("COMMIT");
  });
});

describe("draft order tools", () => {
  it("are listed with the right annotations", async () => {
    const tools = (await rpc(alice.accessToken, "tools/list", {})).result?.tools as { name: string; annotations?: Record<string, boolean> }[];
    const hints = (name: string) => tools.find((t) => t.name === name)?.annotations;
    expect(hints("add_to_draft")).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    expect(hints("view_draft")).toMatchObject({ readOnlyHint: true, openWorldHint: false });
    expect(hints("clear_draft")).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
    expect(hints("submit_draft")).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  });

  it("builds a draft over several calls, in the company's own spelling", async () => {
    await callTool(alice, "clear_draft");
    const first = await callTool(alice, "add_to_draft", { lines: [{ product: "sugar 1kg", quantity: 10 }] });
    expect(first.isError).not.toBe(true);
    expect(draftOf(first)).toMatchObject({ customer: null, ready_to_submit: false, lines: [{ product: "Sugar 1kg", quantity: 10 }] });

    await callTool(alice, "add_to_draft", { lines: [{ product: "Cooking Oil 5L", quantity: 3 }] });
    await callTool(alice, "add_to_draft", { customer: "lahore mart", lines: [{ product: "SUGAR 1KG", quantity: 5 }] });

    const view = await callTool(alice, "view_draft");
    const draft = draftOf(view);
    expect(draft.customer).toBe("Lahore Mart");
    expect(draft.ready_to_submit).toBe(true);
    // The same product, added twice, is one line with the quantities added.
    expect(draft.lines.map((l) => [l.product, l.quantity])).toEqual([
      ["Cooking Oil 5L", 3],
      ["Sugar 1kg", 15],
    ]);
    // Today's list price for the estimate (Cooking Oil lists at 3450).
    expect(draft.lines[0]).toMatchObject({ unit_price: 3450, line_total: 10350 });
    expect(draft.estimated_total).toBeCloseTo(draft.lines.reduce((s, l) => s + (l.line_total ?? 0), 0), 2);
  });

  it("refuses an unknown product or customer and leaves the draft unchanged", async () => {
    const before = draftOf(await callTool(alice, "view_draft"));
    const product = await callTool(alice, "add_to_draft", { lines: [{ product: "Unicorn Milk", quantity: 1 }] });
    const customer = await callTool(alice, "add_to_draft", { customer: "Nobody Shop" });
    expect(product.isError).toBe(true);
    expect(textOf(product)).toContain('No product "Unicorn Milk" in your company');
    expect(customer.isError).toBe(true);
    expect(draftOf(await callTool(alice, "view_draft"))).toEqual(before);
  });

  it("keeps each user's draft to themselves", async () => {
    // carol, in another company, sees an empty draft, not alice's.
    const theirs = await callTool(carol, "view_draft");
    expect(textOf(theirs)).toBe("The draft is empty.");
    expect(JSON.stringify(theirs)).not.toContain("Lahore Mart");
  });

  it("refuses a draft with no customer, and saves nothing", async () => {
    await callTool(alice, "clear_draft");
    await callTool(alice, "add_to_draft", { lines: [{ product: "Sugar 1kg", quantity: 1 }] });
    const result = await callTool(alice, "submit_draft", { order_number: "DRAFT-0" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("no customer");
    expect(await countOrders(alice.orgId, "DRAFT-0")).toBe(0);
    // The draft is kept, so the user can add the customer and try again.
    expect(draftOf(await callTool(alice, "view_draft")).lines).toHaveLength(1);
  });

  it("submits the draft as an order, then clears the draft", async () => {
    await callTool(alice, "add_to_draft", { customer: "Lahore Mart", lines: [{ product: "Cooking Oil 5L", quantity: 3 }] });
    const result = await callTool(alice, "submit_draft", { order_number: "DRAFT-1" });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ order_number: "DRAFT-1", customer: "Lahore Mart" });
    expect(textOf(result)).toContain("The draft is now empty.");
    expect(await countOrders(alice.orgId, "DRAFT-1")).toBe(1);
    expect(textOf(await callTool(alice, "view_draft"))).toBe("The draft is empty.");

    // Nothing left to submit: refused, and still only one order.
    const again = await callTool(alice, "submit_draft", { order_number: "DRAFT-1" });
    expect(again.isError).toBe(true);
    expect(await countOrders(alice.orgId, "DRAFT-1")).toBe(1);
  });

  it("keeps the draft when the order number is already used by a different order", async () => {
    await callTool(alice, "add_to_draft", { customer: "Lahore Mart", lines: [{ product: "Sugar 1kg", quantity: 2 }] });
    // DRAFT-1 is the order above, with other lines.
    const result = await callTool(alice, "submit_draft", { order_number: "DRAFT-1" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("already exists");
    expect(draftOf(await callTool(alice, "view_draft")).lines).toEqual([expect.objectContaining({ product: "Sugar 1kg", quantity: 2 })]);
    // Retrying the same wrong number is still refused: the saved order isn't this draft.
    expect((await callTool(alice, "submit_draft", { order_number: "DRAFT-1" })).isError).toBe(true);
    expect(await countOrders(alice.orgId, "DRAFT-1")).toBe(1);
  });

  it("finishes a submit that saved the order but failed before clearing the draft, without a second order", async () => {
    await callTool(alice, "clear_draft");
    await callTool(alice, "add_to_draft", { customer: "Lahore Mart", lines: [{ product: "Sugar 1kg", quantity: 4 }] });

    // Simulate the first submit_draft getting as far as saving the order:
    // the draft is marked as being submitted, and the order is in Neon...
    const { stub, owner } = userState({ orgId: alice.orgId, userId: alice.userId });
    await stub.beginSubmit(owner, "DRAFT-2");
    const firstTry = await callTool(alice, "create_order", { order_number: "DRAFT-2", customer: "Lahore Mart", lines: [{ product: "Sugar 1kg", quantity: 4 }] });
    expect(firstTry.isError).not.toBe(true);
    // ...but the draft was never cleared. The retry recognises its own order.
    const retry = await callTool(alice, "submit_draft", { order_number: "DRAFT-2" });
    expect(retry.isError).not.toBe(true);
    expect(textOf(retry)).toContain("Already saved order DRAFT-2");
    expect(await countOrders(alice.orgId, "DRAFT-2")).toBe(1);
    expect(textOf(await callTool(alice, "view_draft"))).toBe("The draft is empty.");
  });

  it("clears the draft, and clearing again changes nothing", async () => {
    await callTool(alice, "add_to_draft", { lines: [{ product: "Sugar 1kg", quantity: 1 }] });
    const cleared = await callTool(alice, "clear_draft");
    expect(cleared.structuredContent).toEqual({ cleared_lines: 1 });
    const again = await callTool(alice, "clear_draft");
    expect(again.structuredContent).toEqual({ cleared_lines: 0 });
    expect(textOf(again)).toContain("already empty");
  });

  it("refuses too large a quantity and leaves the draft unchanged", async () => {
    await callTool(alice, "add_to_draft", { lines: [{ product: "Sugar 1kg", quantity: 99_999 }] });
    const result = await callTool(alice, "add_to_draft", { lines: [{ product: "Sugar 1kg", quantity: 2 }] });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("over the limit");
    expect(draftOf(await callTool(alice, "view_draft")).lines).toEqual([expect.objectContaining({ quantity: 99_999 })]);
    await callTool(alice, "clear_draft");
  });
});
