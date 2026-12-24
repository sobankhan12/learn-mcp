import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { forTenant } from "../src/db/tenant";
import { recordOrderEvents } from "../src/events/outbox";
import { consumeImportBatch } from "../src/imports/consumer";
import { saveOrderIn } from "../src/sales/save-order";
import { serviceContext } from "../src/tenant/context";
import { catchQueue, createOrder, eventRows, poll, queueMessage, seedSales, setTarget } from "./helpers/events";
import { rpc } from "./helpers/mcp";
import { type Connection, signUpAndConnect } from "./helpers/oauth";
import { withOwnerDb } from "./helpers/owner-db";

/**
 * The outbox (step 15, prompt 4): an order and its events are saved together
 * or not at all, each event once, and events/poll reads them back.
 *
 * Every test uses a month of its own, so the totals don't mix.
 */

let ada: Connection;
let bob: Connection; // another company
let queue: ReturnType<typeof catchQueue>;

beforeAll(async () => {
  ada = await signUpAndConnect();
  bob = await signUpAndConnect();
  await Promise.all([seedSales(ada.orgId), seedSales(bob.orgId)]);
});
beforeEach(() => {
  queue = catchQueue();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const orderCount = (orgId: string, number: string) =>
  withOwnerDb(async (db) => (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE order_number = $1", [number])).rows[0]?.n, { tenant: orgId });
const eventsOf = async (orgId: string, name: string, match: string) => (await eventRows(orgId)).filter((e) => e.name === name && JSON.stringify(e.data).includes(match));

describe("order.created", () => {
  it("is written with the order, in the tenant envelope, and one small message is queued", async () => {
    const result = await createOrder(ada, { order_number: "EV-1", quantity: 3 });
    expect(result.isError).not.toBe(true);
    const [event, ...others] = await eventsOf(ada.orgId, "order.created", "EV-1");
    expect(others).toEqual([]);
    expect(event).toMatchObject({ data: { order_number: "EV-1", customer: "Lahore Mart", total: result.structuredContent?.total }, actor_id: ada.userId, published: false });
    expect(event?.dedupe_key).toBe(`order.created:${event?.data.order_id}`);
    // The message says whose event it is, and nothing about the order.
    expect(queue.take()).toEqual([{ kind: "publish", tenant: { orgId: ada.orgId, userId: ada.userId, requestId: expect.any(String) } }]);
  });

  it("is not written for an order that was refused", async () => {
    await createOrder(ada, { order_number: "EV-2" });
    queue.take();
    expect((await createOrder(ada, { order_number: "EV-2" })).isError).toBe(true); // the number is taken
    expect((await createOrder(ada, { order_number: "EV-3", product: "No Such Product" })).isError).toBe(true);
    expect(await eventsOf(ada.orgId, "order.created", "EV-2")).toHaveLength(1);
    expect(await eventsOf(ada.orgId, "order.created", "EV-3")).toEqual([]);
    expect(queue.messages).toEqual([]);
  });

  it("goes away with an order that is rolled back after it was written", async () => {
    const tenant = { orgId: ada.orgId, userId: ada.userId, requestId: crypto.randomUUID() };
    const attempt = forTenant(await serviceContext(tenant), async (db, { orgId }) => {
      const saved = await saveOrderIn(db, orgId, { order_number: "EV-4", customer: "Lahore Mart", lines: [{ product: "Sugar 1kg", quantity: 1 }] });
      if (!saved.ok || !saved.orderId) throw new Error("not saved");
      expect(await recordOrderEvents(db, tenant, { announce: [{ orderId: saved.orderId, order: saved.order }], dates: [saved.order.order_date] })).toBeGreaterThan(0);
      throw new Error("something failed just before the commit");
    });
    await expect(attempt).rejects.toThrow("just before the commit");
    expect(await orderCount(ada.orgId, "EV-4")).toBe(0);
    expect(await eventsOf(ada.orgId, "order.created", "EV-4")).toEqual([]);
  });

  it("is kept, and the order still succeeds, when the queue is down", async () => {
    vi.spyOn(env.EVENTS, "send").mockRejectedValue(new Error("queue down"));
    expect((await createOrder(ada, { order_number: "EV-5" })).isError).not.toBe(true);
    expect(await eventsOf(ada.orgId, "order.created", "EV-5")).toMatchObject([{ published: false }]);
  });

  it("is written once, however often it is recorded", async () => {
    const tenant = { orgId: ada.orgId, userId: ada.userId, requestId: crypto.randomUUID() };
    const order = { order_number: "EV-6", order_date: "2020-01-01", customer: "Lahore Mart", lines: [], total: 5 };
    const record = async () => forTenant(await serviceContext(tenant), (db) => recordOrderEvents(db, tenant, { announce: [{ orderId: "987654321", order }], dates: ["2020-01-01"] }));
    expect(await record()).toBe(1);
    expect(await record()).toBe(0);
    expect(await eventsOf(ada.orgId, "order.created", "EV-6")).toHaveLength(1);
  });
});

describe("sales.threshold_reached", () => {
  it("fires on the order that reaches the target, once per month and target", async () => {
    const price = (await createOrder(ada, { order_number: "TH-1", order_date: "2021-01-05" })).structuredContent!.total;
    await setTarget(ada.orgId, price * 3);
    await createOrder(ada, { order_number: "TH-2", order_date: "2021-01-06" });
    expect(await eventsOf(ada.orgId, "sales.threshold_reached", "2021-01")).toEqual([]); // two of three

    await createOrder(ada, { order_number: "TH-3", order_date: "2021-01-31" }); // exactly the target
    await createOrder(ada, { order_number: "TH-4", order_date: "2021-01-07" }); // past it: no second event
    expect((await eventsOf(ada.orgId, "sales.threshold_reached", "2021-01")).map((e) => e.data)).toEqual([{ month: "2021-01", total: price * 3, threshold: price * 3 }]);

    // A new target is a new thing to reach, and the next order reports it.
    await setTarget(ada.orgId, price * 2);
    await createOrder(ada, { order_number: "TH-5", order_date: "2021-01-08" });
    expect(await eventsOf(ada.orgId, "sales.threshold_reached", "2021-01")).toHaveLength(2);
    // Next month starts again from zero.
    await createOrder(ada, { order_number: "TH-6", order_date: "2021-02-01" });
    expect(await eventsOf(ada.orgId, "sales.threshold_reached", "2021-02")).toEqual([]);
  });

  it("never fires without a target", async () => {
    await setTarget(ada.orgId, null);
    await createOrder(ada, { order_number: "TH-7", order_date: "2021-03-01", quantity: 100_000 });
    expect(await eventsOf(ada.orgId, "sales.threshold_reached", "2021-03")).toEqual([]);
  });

  it("fires exactly once when several orders cross the target at the same moment", async () => {
    const price = (await createOrder(ada, { order_number: "TH-10", order_date: "2021-04-01" })).structuredContent!.total;
    await setTarget(ada.orgId, price * 4);
    const results = await Promise.all([1, 2, 3, 4, 5].map((n) => createOrder(ada, { order_number: `TH-1${n}`, order_date: "2021-04-02" })));
    expect(results.filter((r) => r.isError)).toEqual([]);
    expect((await eventsOf(ada.orgId, "sales.threshold_reached", "2021-04")).map((e) => e.data)).toEqual([{ month: "2021-04", total: price * 4, threshold: price * 4 }]);
  });

  it("counts a bulk import, which sends no order.created", async () => {
    await setTarget(ada.orgId, 1);
    const sent: unknown[] = [];
    vi.spyOn(env.ORDER_IMPORTS, "sendBatch").mockImplementation(async (batch) => {
      for (const m of batch) sent.push(m.body);
      return undefined as never;
    });
    const csv = "order_number,order_date,customer,product,quantity\nIM-1,2021-05-01,Lahore Mart,Sugar 1kg,1\nIM-2,2021-05-02,Lahore Mart,Sugar 1kg,1";
    await rpc(ada.accessToken, "tools/call", { name: "bulk_import_orders", arguments: { csv } }, "bulk_import_orders");
    await consumeImportBatch([queueMessage(sent[0])], env);
    expect(await orderCount(ada.orgId, "IM-2")).toBe(1);
    expect(await eventsOf(ada.orgId, "order.created", "IM-")).toEqual([]);
    expect(await eventsOf(ada.orgId, "sales.threshold_reached", "2021-05")).toHaveLength(1);
    expect(queue.take()).toMatchObject([{ kind: "publish", tenant: { orgId: ada.orgId } }]);
    await setTarget(ada.orgId, null);
  });
});

describe("events/poll", () => {
  const result = async (...args: Parameters<typeof poll>) => {
    const reply = await poll(...args);
    expect(reply.error).toBeUndefined();
    return reply.result as { events: { eventId: string; data: { order_number: string } }[]; cursor: string; truncated: boolean; hasMore: boolean; nextPollMs: number };
  };

  it("starts from now, then returns what is new, in order and in pages", async () => {
    const start = await result(ada, "order.created", { cursor: null });
    expect(start).toMatchObject({ events: [], truncated: false, hasMore: false, nextPollMs: 60_000 });
    for (const n of [1, 2, 3]) await createOrder(ada, { order_number: `PO-${n}` });

    const first = await result(ada, "order.created", { cursor: start.cursor, maxEvents: 2 });
    expect(first.events.map((e) => e.data.order_number)).toEqual(["PO-1", "PO-2"]);
    expect(first.hasMore).toBe(true);
    const second = await result(ada, "order.created", { cursor: first.cursor });
    expect(second.events.map((e) => e.data.order_number)).toEqual(["PO-3"]);
    // The same cursor gives the same events with the same IDs, so a client can drop copies.
    expect(await result(ada, "order.created", { cursor: first.cursor })).toEqual(second);
    expect((await result(ada, "order.created", { cursor: second.cursor })).events).toEqual([]);
    // The other event type has its own stream.
    expect((await result(ada, "sales.threshold_reached", { cursor: start.cursor })).events).toEqual([]);
  });

  it("says so when old events were skipped", async () => {
    const start = await result(ada, "order.created");
    await createOrder(ada, { order_number: "PO-OLD" });
    await withOwnerDb((db) => db.query("UPDATE events SET occurred_at = now() - interval '8 days' WHERE org_id = $1 AND data->>'order_number' = 'PO-OLD'", [ada.orgId]), { tenant: ada.orgId });
    expect(await result(ada, "order.created", { cursor: start.cursor })).toMatchObject({ events: [], truncated: true });
  });

  it("never shows another company's events, whatever cursor is sent", async () => {
    await createOrder(ada, { order_number: "PO-ADA" });
    const bobs = await result(bob, "order.created", { cursor: "0" });
    expect(bobs.events).toEqual([]);
    // Ada's cursor is ahead of anything in Bob's company: he is put back at his own newest event.
    const adas = await result(ada, "order.created");
    expect(await result(bob, "order.created", { cursor: adas.cursor })).toMatchObject({ events: [], cursor: bobs.cursor, truncated: true });
  });

  it("refuses unknown events, arguments, malformed cursors and push", async () => {
    expect((await poll(ada, "order.deleted")).error).toMatchObject({ code: -32023, data: { kind: "event" } });
    expect((await poll(ada, "order.created", { arguments: { org_id: bob.orgId } })).error?.code).toBe(-32602);
    expect((await poll(ada, "order.created", { cursor: "1; DROP TABLE events" })).error?.code).toBe(-32602);
    expect((await rpc(ada.accessToken, "events/stream", { name: "order.created" }, "order.created")).error).toMatchObject({ code: -32026, data: { value: "push" } });
  });

  it("refuses a Mcp-Name header that is missing or names another event", async () => {
    for (const header of [undefined, "sales.threshold_reached"]) {
      await expect(rpc(ada.accessToken, "events/poll", { name: "order.created" }, header)).rejects.toThrow(/HTTP 400.*-32020/);
    }
  });
});
