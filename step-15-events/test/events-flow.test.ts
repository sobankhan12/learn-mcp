import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type EventName, type EventOccurrence, listEventTypes } from "../src/events/definitions";
import { catchQueue, createOrder, poll, seedSales, setTarget } from "./helpers/events";
import { rpc } from "./helpers/mcp";
import { type Connection, signUpAndConnect } from "./helpers/oauth";

/**
 * From an event to a widget or a report task (step 15, prompt 5): the example
 * flows in EVENTS.md, part 2, section 9. The test plays the client: it takes an
 * event and uses only what is in it to make the calls the event type's
 * description recommends. It can't show that a real model chooses to.
 */

const TASKS = { "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/tasks": {} } } };

let omar: Connection; // saves the orders
let sana: Connection; // a member of the same company, whose app watches for events
let zara: Connection; // another company

beforeAll(async () => {
  omar = await signUpAndConnect();
  sana = await signUpAndConnect({ join: { orgId: omar.orgId, role: "member" } });
  zara = await signUpAndConnect();
  await seedSales(omar.orgId);
  catchQueue(); // these flows poll, so nothing needs the queue
});
afterAll(() => {
  vi.restoreAllMocks();
});

async function call(c: Connection, name: string, args: Record<string, unknown>, tasks = false) {
  const reply = await rpc(c.accessToken, "tools/call", { name, arguments: args, ...(tasks && { _meta: TASKS }) }, name);
  expect(reply.error, JSON.stringify(reply.error)).toBeUndefined();
  expect(reply.result?.isError, JSON.stringify(reply.result)).not.toBe(true);
  return reply.result as { resultType?: string; taskId?: string; structuredContent?: Record<string, unknown> };
}

const pollFor = async (c: Connection, name: EventName, cursor: string | null) =>
  (await poll(c, name, { cursor })).result as { events: EventOccurrence[]; cursor: string };

/** The tools as the client lists them, by name. */
async function tools(c: Connection) {
  const listed = (await rpc(c.accessToken, "tools/list", {})).result?.tools as {
    name: string;
    annotations: { readOnlyHint?: boolean };
    inputSchema: { properties: Record<string, unknown> };
    _meta?: { ui?: { resourceUri?: string } };
  }[];
  return new Map(listed.map((t) => [t.name, t]));
}

describe("the advice in the event descriptions", () => {
  it("names real tools: a widget that only reads first, and a report only as an offer", async () => {
    const all = await tools(sana);
    const described = Object.fromEntries(listEventTypes().map((e) => [e.name, e.description]));
    const named = (text: string) => [...all.keys()].filter((tool) => new RegExp(`\\b${tool}\\b`).test(text));

    expect(named(described["order.created"]!)).toEqual(["list_orders"]);
    expect(named(described["sales.threshold_reached"]!).sort()).toEqual(["generate_sales_report", "get_sales_summary"]);
    for (const [tool, widget] of [["list_orders", "orders-table"], ["get_sales_summary", "sales-chart"], ["generate_sales_report", "task-status"]] as const) {
      expect(all.get(tool)?._meta?.ui?.resourceUri).toContain(widget);
    }
    expect(all.get("list_orders")?.annotations.readOnlyHint).toBe(true);
    expect(all.get("get_sales_summary")?.annotations.readOnlyHint).toBe(true);
    expect(all.get("list_orders")?.inputSchema.properties).toHaveProperty("order_number");
    // The one tool that writes comes after the user's yes.
    expect(all.get("generate_sales_report")?.annotations.readOnlyHint).toBe(false);
    expect(described["sales.threshold_reached"]).toMatch(/only if the user agrees call generate_sales_report/);
  });
});

describe("order.created", () => {
  it("leads to the order in the OrdersTable widget", async () => {
    const { cursor } = await pollFor(sana, "order.created", null);
    // Back-dated, so it would not be on the first page of a plain list.
    await createOrder(omar, { order_number: "FLOW-1", order_date: "2020-02-03" });
    const [event] = (await pollFor(sana, "order.created", cursor)).events;
    if (event?.name !== "order.created") throw new Error("no event");

    const shown = await call(sana, "list_orders", { order_number: event.data.order_number });
    expect(shown.structuredContent).toMatchObject({
      total_matching: 1,
      orders: [{ order_number: "FLOW-1", order_date: "2020-02-03", customer: event.data.customer, total: event.data.total }],
    });
    // The event's values open nothing in another company.
    expect((await call(zara, "list_orders", { order_number: event.data.order_number })).structuredContent).toMatchObject({ orders: [] });
  });
});

describe("sales.threshold_reached", () => {
  it("leads to the month's chart, then to a report task once the user agrees", async () => {
    const { cursor } = await pollFor(sana, "sales.threshold_reached", null);
    await setTarget(omar.orgId, 1);
    await createOrder(omar, { order_number: "FLOW-2", order_date: "2020-02-29", quantity: 2 });
    const { events } = await pollFor(sana, "sales.threshold_reached", cursor);
    expect(events).toHaveLength(1);
    const [event] = events;
    if (event?.name !== "sales.threshold_reached") throw new Error("no event");
    expect(event.data.month).toBe("2020-02");

    // At once: the chart, for the first to the last day of the event's month.
    const [year, month] = event.data.month.split("-").map(Number) as [number, number];
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const chart = await call(sana, "get_sales_summary", { group_by: "product", from: `${event.data.month}-01`, to: `${event.data.month}-${lastDay}` });
    expect((chart.structuredContent?.totals as { revenue: number }).revenue).toBe(event.data.total);

    // After Sana's yes: the report, as a task she can follow.
    const handle = await call(sana, "generate_sales_report", { year }, true);
    expect(handle.resultType).toBe("task");
    let task: Record<string, unknown> = { status: "working" };
    for (let i = 0; i < 90 && task.status === "working"; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      const reply = await rpc(sana.accessToken, "tasks/get", { taskId: handle.taskId, _meta: TASKS }, handle.taskId);
      expect(reply.error).toBeUndefined();
      task = reply.result ?? {};
    }
    expect(task).toMatchObject({ status: "completed", result: { structuredContent: { report_id: handle.taskId, status: "awaiting_approval" } } });
  });
});
