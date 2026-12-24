import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { consumeEventBatch } from "../src/events/consumer";
import type { EventName, EventOccurrence } from "../src/events/definitions";
import { catchQueue, createOrder, drain, newSecret, poll, pretendEndpoint, queueMessage, type Received, seedSales, setTarget, subscribe } from "./helpers/events";
import { rpc } from "./helpers/mcp";
import { type Connection, signUpAndConnect } from "./helpers/oauth";
import { withOwnerDb } from "./helpers/owner-db";

/**
 * Step 15, prompt 6: the promises that matter most, on every route at once
 * (events/poll, webhook and list_recent_events):
 *
 * 1. one company never receives another company's events
 * 2. a duplicate delivery is ignored
 *
 * and the fallback tool itself.
 */

interface RecentEvents {
  events: EventOccurrence[];
  cursor: string;
  has_more: boolean;
  truncated: boolean;
}

const NAMES: EventName[] = ["order.created", "sales.threshold_reached"];
let a: Connection;
let b: Connection;
let queue: ReturnType<typeof catchQueue>;

beforeAll(async () => {
  a = await signUpAndConnect();
  b = await signUpAndConnect();
  await Promise.all([seedSales(a.orgId), seedSales(b.orgId)]);
});
beforeEach(() => {
  queue = catchQueue();
});
afterEach(() => {
  vi.restoreAllMocks();
});

async function recent(c: Connection, args: Record<string, unknown> = {}) {
  const reply = await rpc(c.accessToken, "tools/call", { name: "list_recent_events", arguments: args }, "list_recent_events");
  expect(reply.error).toBeUndefined();
  return reply.result as { isError?: boolean; content: { text: string }[]; structuredContent: RecentEvents };
}

/** Subscribes to both events at an address of the caller's own. */
async function watch(c: Connection): Promise<string> {
  const url = `https://hooks.example.org/${crypto.randomUUID()}`;
  for (const name of NAMES) expect((await subscribe(c, name, { url, secret: newSecret() })).error).toBeUndefined();
  return url;
}

/** What a receiver keeps: it drops an event whose eventId it has seen. */
const distinct = (received: Received[]) => [...new Map(received.map((r) => [r.body.eventId, r.body])).values()];

describe("one company never receives another company's events", () => {
  it("on any route, in either direction, for either event", async () => {
    const endpoint = pretendEndpoint();
    const [aUrl, bUrl] = [await watch(a), await watch(b)];
    // Both companies save an order with the same number in the same month, and both reach their target.
    await Promise.all([setTarget(a.orgId, 1), setTarget(b.orgId, 1)]);
    const orders = await Promise.all([
      createOrder(a, { order_number: "SAME-1", order_date: "2020-05-01", quantity: 2 }),
      createOrder(b, { order_number: "SAME-1", order_date: "2020-05-01", quantity: 5 }),
    ]);
    const totals = orders.map((o) => o.structuredContent!.total);
    expect(totals[0]).not.toBe(totals[1]);
    expect(await drain(queue)).toEqual([]);

    const ids: Set<string>[] = [];
    for (const [c, url, total] of [[a, aUrl, totals[0]], [b, bUrl, totals[1]]] as const) {
      const byWebhook = endpoint.events().filter((r) => r.url === url).map((r) => r.body as unknown as EventOccurrence);
      const byTool = (await recent(c, { after: "0" })).structuredContent.events;
      const byPoll = (await Promise.all(NAMES.map(async (n) => (await poll(c, n, { cursor: "0" })).result?.events as EventOccurrence[]))).flat();
      // Each route gives exactly the company's own two events, with the same IDs.
      for (const route of [byWebhook, byTool, byPoll]) {
        expect(route.map((e) => e.name).sort()).toEqual(NAMES);
        expect(route.map((e) => e.data.total)).toEqual([total, total]);
        expect(new Set(route.map((e) => e.eventId))).toEqual(new Set(byTool.map((e) => e.eventId)));
      }
      ids.push(new Set(byTool.map((e) => e.eventId)));
    }
    expect([...ids[0]!].filter((id) => ids[1]!.has(id))).toEqual([]);
    // Nothing went anywhere else.
    expect(new Set(endpoint.events().map((r) => r.url))).toEqual(new Set([aUrl, bUrl]));
  });

  it("even with the other company's cursor or a company named in the arguments", async () => {
    await createOrder(a, { order_number: "ISO-1" });
    const theirs = (await recent(a)).structuredContent.cursor;
    const mine = await recent(b, { after: theirs });
    expect(mine.structuredContent).toMatchObject({ events: [], truncated: true });
    expect((await recent(b, { org_id: a.orgId })).isError).toBe(true);
    expect(JSON.stringify(await recent(b, { limit: 50 }))).not.toContain("ISO-1");
  });

  it("nor after an admin is demoted to member: they still get their own company's events, and only those", async () => {
    const endpoint = pretendEndpoint();
    const c = await signUpAndConnect({ join: { orgId: a.orgId, role: "admin" } });
    const url = await watch(c);
    await env.DB.prepare(`UPDATE member SET role = 'member' WHERE "userId" = ? AND "organizationId" = ?`).bind(c.userId, a.orgId).run();
    await createOrder(a, { order_number: "ISO-2" });
    await createOrder(b, { order_number: "ISO-3" });
    await drain(queue);
    expect(endpoint.events().filter((r) => r.url === url).map((r) => (r.body.data as { order_number?: string }).order_number)).toEqual(["ISO-2"]);
  });
});

describe("a duplicate delivery is ignored", () => {
  it("by the server when the queue repeats a message, and by a receiver when a POST is repeated", async () => {
    // The endpoint takes the first POST, but its answer never reaches us.
    let lost = true;
    const endpoint = pretendEndpoint(() => {
      if (!lost) return new Response("ok");
      lost = false;
      throw new DOMException("no answer", "TimeoutError");
    });
    const c = await signUpAndConnect({ join: { orgId: b.orgId, role: "member" } });
    const url = `https://hooks.example.org/${crypto.randomUUID()}`;
    await subscribe(c, "order.created", { url, secret: newSecret() });
    await createOrder(b, { order_number: "DUP-1" });
    const publish = queue.take();
    await consumeEventBatch(publish.map((m) => queueMessage(m)), env);
    const deliver = queue.take().filter((m) => m.tenant.userId === c.userId);
    expect(deliver).toHaveLength(1);

    expect(await consumeEventBatch([queueMessage(deliver[0])], env)).toEqual(["retried"]);
    expect(await consumeEventBatch([queueMessage(deliver[0], 2)], env)).toEqual(["acked"]);
    // From here on, every repeat is the server's to ignore.
    await consumeEventBatch([...publish, ...deliver, ...deliver].map((m) => queueMessage(m)), env);
    await drain(queue);

    const received = endpoint.events().filter((r) => r.url === url);
    expect(received).toHaveLength(2); // sent twice, because the first answer was lost
    expect(received[1]?.headers["webhook-id"]).toBe(received[0]?.headers["webhook-id"]);
    expect(distinct(received)).toHaveLength(1); // one event, once the receiver drops the copy
    // And the outbox holds it once.
    expect((await recent(c, { limit: 50 })).structuredContent.events.filter((e) => JSON.stringify(e.data).includes("DUP-1"))).toHaveLength(1);
  });
});

describe("list_recent_events", () => {
  it("gives the newest events, then only what is new since the cursor", async () => {
    for (const n of [1, 2, 3]) await createOrder(a, { order_number: `LR-${n}` });
    const numbers = (r: { structuredContent: RecentEvents }) => r.structuredContent.events.map((e) => (e.name === "order.created" ? e.data.order_number : e.name));
    const newest = await recent(a, { limit: 2, event: "order.created" });
    expect(numbers(newest)).toEqual(["LR-2", "LR-3"]);
    expect(newest.content[0]?.text).toContain("order LR-3 for Lahore Mart");

    const { cursor } = newest.structuredContent;
    expect(numbers(await recent(a, { after: cursor }))).toEqual([]);
    for (const n of [4, 5]) await createOrder(a, { order_number: `LR-${n}` });
    const first = await recent(a, { after: cursor, limit: 1 });
    expect(numbers(first)).toEqual(["LR-4"]);
    expect(first.structuredContent.has_more).toBe(true);
    expect(numbers(await recent(a, { after: first.structuredContent.cursor }))).toEqual(["LR-5"]);
    expect(numbers(await recent(a, { event: "sales.threshold_reached", after: cursor }))).toEqual([]);
  });

  it("keeps events 9, 10 and 11 in order, page by page, on every route", async () => {
    // As text, "10" sorts before "9". A company of its own, whose next event is number 9.
    const c = await signUpAndConnect();
    await seedSales(c.orgId);
    await withOwnerDb((db) => db.query("INSERT INTO event_counters (org_id, last_seq) VALUES ($1, 8)", [c.orgId]), { tenant: c.orgId });
    for (const n of [9, 10, 11]) await createOrder(c, { order_number: `N-${n}` });
    const number = (e: EventOccurrence | undefined) => (e?.name === "order.created" ? e.data.order_number : undefined);
    let [toolCursor, pollCursor] = ["0", "0"];
    for (const expected of ["N-9", "N-10", "N-11"]) {
      const tool = (await recent(c, { after: toolCursor, limit: 1 })).structuredContent;
      const polled = (await poll(c, "order.created", { cursor: pollCursor, maxEvents: 1 })).result as { events: EventOccurrence[]; cursor: string };
      expect([number(tool.events[0]), number(polled.events[0])]).toEqual([expected, expected]);
      [toolCursor, pollCursor] = [tool.cursor, polled.cursor];
    }
    expect((await recent(c, { limit: 2 })).structuredContent.events.map(number)).toEqual(["N-10", "N-11"]);
  });

  it("leaves out events over 7 days old, and refuses a made-up cursor or event", async () => {
    await createOrder(a, { order_number: "LR-OLD" });
    await withOwnerDb((db) => db.query("UPDATE events SET occurred_at = now() - interval '8 days' WHERE org_id = $1 AND data->>'order_number' = 'LR-OLD'", [a.orgId]), { tenant: a.orgId });
    expect(JSON.stringify(await recent(a, { limit: 50 }))).not.toContain("LR-OLD");
    expect((await recent(a, { after: "yesterday" })).content[0]?.text).toContain("isn't a cursor");
    expect((await recent(a, { event: "order.deleted" })).isError).toBe(true);
  });
});
