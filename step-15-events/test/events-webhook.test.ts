import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { consumeEventBatch, consumeEventDeadLetters } from "../src/events/consumer";
import type { EventMessage } from "../src/events/queue";
import { type CompanyEvents, MAX_SUBSCRIPTIONS_PER_USER } from "../src/state/company-events";
import { companyEvents } from "../src/state/company-events-stub";
import { catchQueue, createOrder, drain, eventRows, newSecret, poll, pretendEndpoint, queueMessage, seedSales, signedBy, subscribe, unsubscribe } from "./helpers/events";
import { type Connection, signUpAndConnect } from "./helpers/oauth";

/**
 * Webhook delivery (step 15, prompt 4), end to end: subscribe through /mcp,
 * save an order with create_order, run the caught queue messages, and look at
 * what a pretend endpoint received.
 */

let ada: Connection; // admin of company A
let bob: Connection; // admin of company B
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

const EVENT = "order.created";
let n = 0;
/** An address of its own for each test, so subscriptions don't mix. */
const newUrl = () => `https://hooks.example.org/${++n}-${crypto.randomUUID()}`;

/** A new member of a company, so each test has its own subscriber and rate limit. */
const newMember = (company: Connection) => signUpAndConnect({ join: { orgId: company.orgId, role: "member" } });

async function subscribed(c: Connection, url = newUrl(), secret = newSecret(), params: Record<string, unknown> = {}) {
  const reply = await subscribe(c, EVENT, { url, secret }, params);
  expect(reply.error).toBeUndefined();
  return { url, secret, result: reply.result as { id: string; refreshBefore: string; cursor: string; truncated: boolean; deliveryStatus?: { lastError: string | null } } };
}

const removeMember = (c: Connection) => env.DB.prepare('DELETE FROM member WHERE "userId" = ? AND "organizationId" = ?').bind(c.userId, c.orgId).run();
const orderNumbers = (list: { body: Record<string, unknown> }[]) => list.map((r) => (r.body.data as { order_number: string }).order_number);

describe("delivery", () => {
  it("sends a signed event to subscribers in the same company only", async () => {
    const endpoint = pretendEndpoint();
    const mia = await newMember(ada);
    const mine = await subscribed(mia);
    const bobs = await subscribed(bob);
    // The address was asked first, and the challenge was signed too.
    expect(endpoint.received.map((r) => r.body.type)).toEqual(["verification", "verification"]);
    expect(await signedBy(endpoint.received[0]!, mine.secret)).toBe(true);

    await createOrder(ada, { order_number: "WH-1" });
    expect(await drain(queue)).toEqual([]);

    const [got, ...others] = endpoint.events();
    expect(others).toEqual([]);
    expect(got?.url).toBe(mine.url);
    expect(got?.url).not.toBe(bobs.url);
    expect(got?.headers["x-mcp-subscription-id"]).toBe(mine.result.id);
    expect(got?.headers["webhook-id"]).toMatch(/^msg_[0-9a-f]{32}$/);
    expect(await signedBy(got!, mine.secret)).toBe(true);
    expect(await signedBy(got!, bobs.secret)).toBe(false);
    // The same event, with the same ID, as events/poll gives.
    const polled = (await poll(mia, EVENT, { cursor: mine.result.cursor })).result as { events: Record<string, unknown>[]; cursor: string };
    const { cursor, ...occurrence } = got!.body;
    expect(polled.events).toContainEqual(occurrence);
    expect(cursor).toBe(polled.cursor);
    expect((await eventRows(ada.orgId)).every((e) => e.published)).toBe(true);
    for (const init of endpoint.inits) expect(init.redirect).toBe("manual");
  });

  it("ignores duplicate queue messages, one after another or at the same moment", async () => {
    const endpoint = pretendEndpoint();
    const mia = await newMember(ada);
    const { url } = await subscribed(mia);
    await createOrder(ada, { order_number: "WH-2" });
    const [publish] = queue.take();
    // "publish" twice at once, then every "deliver" twice at once, then again.
    await consumeEventBatch([queueMessage(publish), queueMessage(publish)], env);
    const deliver = queue.take();
    await consumeEventBatch([...deliver, ...deliver].map((m) => queueMessage(m)), env);
    await consumeEventBatch(deliver.map((m) => queueMessage(m)), env);
    expect(orderNumbers(endpoint.events().filter((r) => r.url === url))).toEqual(["WH-2"]);
  });

  it("retries a failure with the same webhook-id, and holds the cursor back until it is through", async () => {
    let up = false;
    const endpoint = pretendEndpoint(() => new Response(null, { status: up ? 200 : 503 }));
    const mia = await newMember(ada);
    const { url, secret, result } = await subscribed(mia);
    await createOrder(ada, { order_number: "WH-3" });
    const failed = (await drain(queue)).filter((m) => m.tenant.userId === mia.userId);
    expect(failed).toHaveLength(1);
    const renewed = await subscribed(mia, url, secret);
    expect(renewed.result).toMatchObject({ id: result.id, cursor: result.cursor, deliveryStatus: { lastError: "http_5xx" } });

    // A later order gets through, but its cursor must not skip the one still waiting.
    up = true;
    await createOrder(ada, { order_number: "WH-4" });
    await drain(queue);
    const mine = () => endpoint.events().filter((r) => r.url === url);
    expect(mine().at(-1)?.body.cursor).toBe(result.cursor);

    const again = queueMessage(failed[0], 2);
    expect(await consumeEventBatch([again], env)).toEqual(["acked"]);
    expect(orderNumbers(mine())).toEqual(["WH-3", "WH-4", "WH-3"]);
    const [first, , last] = mine();
    expect(last?.headers["webhook-id"]).toBe(first?.headers["webhook-id"]);
    // Everything is through, so the cursor moves on past both.
    expect(Number((await subscribed(mia, url, secret)).result.cursor)).toBeGreaterThan(Number(result.cursor) + 1);
  });

  it("gives up on 410, and when the dead-letter queue says so", async () => {
    let status = 410;
    const endpoint = pretendEndpoint(() => new Response(null, { status }));
    const mia = await newMember(ada);
    const { url, secret } = await subscribed(mia);
    await createOrder(ada, { order_number: "WH-5" });
    expect((await drain(queue)).filter((m) => m.tenant.userId === mia.userId)).toEqual([]); // not retried

    status = 500;
    await createOrder(ada, { order_number: "WH-6" });
    const failed = (await drain(queue)).filter((m) => m.tenant.userId === mia.userId);
    await consumeEventDeadLetters(failed.map((m) => queueMessage(m, 4)));
    const before = endpoint.events().length;
    await consumeEventBatch(failed.map((m) => queueMessage(m)), env);
    expect(endpoint.events()).toHaveLength(before);
    // Given up on, so the cursor no longer waits for it. The event is still there to poll.
    const { cursor } = (await subscribed(mia, url, secret)).result;
    expect(cursor).toBe(((await poll(mia, EVENT)).result as { cursor: string }).cursor);
  });

  it("sends nothing about a removed member's company, even for a delivery already queued", async () => {
    const endpoint = pretendEndpoint();
    const mia = await newMember(ada);
    const { url, secret } = await subscribed(mia);
    await createOrder(ada, { order_number: "WH-7" });
    await consumeEventBatch(queue.take().map((m) => queueMessage(m)), env); // publish: the delivery is waiting
    await removeMember(mia);
    await drain(queue);

    const mine = endpoint.received.filter((r) => r.url === url && r.body.type !== "verification");
    expect(mine.map((r) => r.body)).toEqual([{ type: "terminated", error: { code: -32024, message: "Forbidden", data: { reason: "Access revoked" } } }]);
    expect(await signedBy(mine[0]!, secret)).toBe(true);
    // The subscription is gone, so later orders don't reach it either.
    await createOrder(ada, { order_number: "WH-8" });
    await drain(queue);
    expect(endpoint.received.filter((r) => r.url === url)).toHaveLength(2);
  });

  it("refuses a delivery message that names the wrong company or user", async () => {
    const endpoint = pretendEndpoint();
    const mia = await newMember(ada);
    await subscribed(mia);
    await createOrder(ada, { order_number: "WH-9" });
    await consumeEventBatch(queue.take().map((m) => queueMessage(m)), env);
    const real = queue.take().find((m) => m.tenant.userId === mia.userId) as EventMessage;
    const forged = [
      { ...real, tenant: { ...real.tenant, orgId: bob.orgId, userId: bob.userId } },
      { ...real, tenant: { ...real.tenant, userId: ada.userId } },
      { ...real, extra: "field" },
      { kind: "deliver" },
    ].map((m) => queueMessage(m));
    expect(await consumeEventBatch(forged, env)).toEqual(["acked", "acked", "acked", "acked"]);
    expect(endpoint.events()).toEqual([]);
  });
});

describe("an event the queue never heard about", () => {
  it("is published by the company object's alarm", async () => {
    const endpoint = pretendEndpoint();
    const mia = await newMember(bob);
    const { url } = await subscribed(mia);
    // The send after the commit fails: the order is saved, and nothing is queued.
    const down = vi.spyOn(env.EVENTS, "send").mockRejectedValue(new Error("queue down"));
    expect((await createOrder(bob, { order_number: "SW-1" })).isError).not.toBe(true);
    down.mockRestore();
    queue = catchQueue();

    const stub = companyEvents(bob);
    const alarm = () => runInDurableObject(stub, (_o: CompanyEvents, state) => state.storage.getAlarm());
    expect(await alarm()).toBeLessThanOrEqual(Date.now() + 2 * 60_000);
    // Two minutes pass.
    await runInDurableObject(stub, (_o: CompanyEvents, state) => void state.storage.sql.exec("UPDATE sweep SET due_at = due_at - 121000, armed_at = armed_at - 121000"));
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await drain(queue);
    expect(orderNumbers(endpoint.events().filter((r) => r.url === url))).toEqual(["SW-1"]);
    // Nothing is left to look for: the next alarm is the subscription's end, a day away.
    expect(await alarm()).toBeGreaterThan(Date.now() + 23 * 60 * 60_000);
  });
});

describe("events/subscribe", () => {
  it("refuses a bad address, a weak secret, or an address that doesn't answer the challenge", async () => {
    const endpoint = pretendEndpoint();
    const mia = await newMember(ada);
    const secret = newSecret();
    for (const url of ["http://hooks.example.org/", "https://localhost/x", "https://10.0.0.1/", "https://hooks.example.org:444/"]) {
      expect((await subscribe(mia, EVENT, { url, secret })).error?.code, url).toBe(-32602);
    }
    expect((await subscribe(mia, EVENT, { url: newUrl(), secret: "hunter2" })).error?.code).toBe(-32602);
    expect((await subscribe(mia, EVENT, { url: newUrl(), secret, mode: "push" })).error).toMatchObject({ code: -32026, data: { value: "push" } });
    expect(endpoint.fetch).not.toHaveBeenCalled();

    endpoint.resolve.mockResolvedValue(["192.168.0.10"]);
    expect((await subscribe(mia, EVENT, { url: newUrl(), secret })).error).toMatchObject({ code: -32027, data: { reason: "connection_refused" } });
    expect(endpoint.fetch).not.toHaveBeenCalled();

    endpoint.resolve.mockResolvedValue(["93.184.215.14"]);
    endpoint.fetch.mockImplementation(async () => Response.json({ challenge: "a guess" }));
    const stranger = newUrl();
    expect((await subscribe(mia, EVENT, { url: stranger, secret })).error).toMatchObject({ code: -32027, data: { reason: "challenge_failed" } });
    // And nothing was stored.
    expect((await unsubscribe(mia, EVENT, stranger)).error).toMatchObject({ code: -32023, data: { kind: "subscription" } });
  });

  it("renews with the same call, signs with both secrets for a while, and asks the address only once", async () => {
    const endpoint = pretendEndpoint();
    const mia = await newMember(ada);
    const first = await subscribed(mia);
    const second = await subscribed(mia, first.url, newSecret(), { ttlMs: 60 * 60_000 });
    expect(second.result.id).toBe(first.result.id);
    expect(Date.parse(second.result.refreshBefore)).toBeLessThan(Date.parse(first.result.refreshBefore));
    expect(endpoint.received).toHaveLength(1); // one challenge

    await createOrder(ada, { order_number: "SU-1" });
    await drain(queue);
    const got = endpoint.events().filter((r) => r.url === first.url);
    expect(got).toHaveLength(1);
    expect(await signedBy(got[0]!, first.secret)).toBe(true);
    expect(await signedBy(got[0]!, second.secret)).toBe(true);
  });

  it("replays from a cursor, so a client that was away misses nothing", async () => {
    const endpoint = pretendEndpoint();
    const mia = await newMember(ada);
    const { cursor } = (await poll(mia, EVENT)).result as { cursor: string };
    await createOrder(ada, { order_number: "SU-2" });
    await createOrder(ada, { order_number: "SU-3" });
    await drain(queue); // published before the subscription existed
    const { url } = await subscribed(mia, newUrl(), newSecret(), { cursor });
    await drain(queue);
    expect(orderNumbers(endpoint.events().filter((r) => r.url === url)).sort()).toEqual(["SU-2", "SU-3"]);
  });

  it("allows a limited number per user, and each user only their own", async () => {
    pretendEndpoint();
    const [mia, max] = [await newMember(ada), await newMember(ada)];
    const url = newUrl();
    await subscribed(mia, url);
    expect((await unsubscribe(max, EVENT, url)).error).toMatchObject({ code: -32023, data: { kind: "subscription" } });
    for (let i = 1; i < MAX_SUBSCRIPTIONS_PER_USER; i++) await subscribed(mia);
    expect((await subscribe(mia, EVENT, { url: newUrl(), secret: newSecret() })).error).toMatchObject({ code: -32025, data: { limit: "subscriptions", max: 10 } });
    await subscribed(max); // the limit is mia's, not the company's
    expect((await unsubscribe(mia, EVENT, url)).error).toBeUndefined();
    expect((await unsubscribe(mia, EVENT, url)).error?.code).toBe(-32023);
  });

  it("keeps a company's object closed to another company", async () => {
    pretendEndpoint();
    const mia = await newMember(ada);
    const { url } = await subscribed(mia);
    const adasObject = companyEvents(ada);
    const bobInThere = { orgId: bob.orgId, userId: mia.userId };
    expect(await adasObject.isVerified(bobInThere, url)).toBe(false);
    expect(await adasObject.unsubscribe(bobInThere, { event: EVENT, arguments: {}, url })).toBe(false);
    expect(await adasObject.fanOut(bob.orgId, [{ seq: 1_000_000, name: EVENT }])).toEqual([]);
    expect(await adasObject.endUser(bobInThere)).toEqual([]);
    expect((await unsubscribe(mia, EVENT, url)).error).toBeUndefined(); // still there until its owner ends it
  });
});
