import { env } from "cloudflare:workers";
import { expect, vi } from "vitest";
import copyDemoCompany from "../../db/seed/copy-demo-company.sql?raw";
import { consumeEventBatch } from "../../src/events/consumer";
import type { EventMessage } from "../../src/events/queue";
import { network } from "../../src/events/webhook";
import type { QueueMessage } from "../../src/imports/consumer";
import { rpc } from "./mcp";
import type { Connection } from "./oauth";
import { withOwnerDb } from "./owner-db";

/** Shared by the event tests: a caught queue, a pretend webhook endpoint, and orders to cause events. */

export async function seedSales(orgId: string): Promise<void> {
  await withOwnerDb(async (db) => {
    await db.query("BEGIN");
    await db.query("SELECT set_config('seed.target_org', $1, true)", [orgId]);
    await db.query(copyDemoCompany);
    await db.query("COMMIT");
  });
}

export const setTarget = (orgId: string, target: number | null) =>
  withOwnerDb(
    (db) =>
      db.query(
        "INSERT INTO company_playbooks (org_id, monthly_sales_target, updated_by) VALUES ($1, $2, 'test') ON CONFLICT (org_id) DO UPDATE SET monthly_sales_target = EXCLUDED.monthly_sales_target",
        [orgId, target],
      ),
    { tenant: orgId },
  );

export interface EventRow {
  seq: number;
  name: string;
  data: Record<string, unknown>;
  dedupe_key: string;
  actor_id: string;
  published: boolean;
}

export const eventRows = (orgId: string) =>
  withOwnerDb(
    async (db) =>
      (
        await db.query<EventRow>(
          "SELECT seq::int AS seq, name, data, dedupe_key, actor_id, published_at IS NOT NULL AS published FROM events WHERE org_id = $1 ORDER BY seq",
          [orgId],
        )
      ).rows,
    { tenant: orgId },
  );

export async function createOrder(c: Connection, order: { order_number: string; order_date?: string; quantity?: number; product?: string }) {
  const { quantity = 1, product = "Sugar 1kg", ...rest } = order;
  const reply = await rpc(c.accessToken, "tools/call", { name: "create_order", arguments: { customer: "Lahore Mart", lines: [{ product, quantity }], ...rest } }, "create_order");
  return reply.result as { isError?: boolean; content: { text: string }[]; structuredContent?: { total: number } };
}

/** Catches what the Worker puts on the events queue, instead of letting it run. */
export function catchQueue() {
  const messages: EventMessage[] = [];
  vi.spyOn(env.EVENTS, "send").mockImplementation(async (body) => {
    messages.push(body as EventMessage);
    return undefined as never;
  });
  vi.spyOn(env.EVENTS, "sendBatch").mockImplementation(async (batch) => {
    for (const m of batch) messages.push(m.body as EventMessage);
    return undefined as never;
  });
  return {
    messages,
    /** Empties the queue and returns what was in it. */
    take: () => messages.splice(0),
  };
}

export function queueMessage(body: unknown, attempts = 1) {
  const m = { id: crypto.randomUUID(), body, attempts, ack: vi.fn<() => void>(), retry: vi.fn<(options?: { delaySeconds?: number }) => void>() };
  return m satisfies QueueMessage;
}

/** Runs caught messages, and whatever they queue in turn, until the queue is empty. Failed ones are returned. */
export async function drain(queue: ReturnType<typeof catchQueue>): Promise<EventMessage[]> {
  const failed: EventMessage[] = [];
  for (let round = 0; queue.messages.length > 0; round++) {
    expect(round, "the queue never empties").toBeLessThan(10);
    const batch = queue.take();
    const results = await consumeEventBatch(batch.map((b) => queueMessage(b)), env);
    failed.push(...batch.filter((_, i) => results[i] === "retried"));
  }
  return failed;
}

export interface Received {
  url: string;
  headers: Record<string, string>;
  raw: string;
  body: Record<string, unknown> & { cursor?: string; eventId?: string; type?: string };
}

/** A pretend webhook endpoint: it answers the challenge and records every POST. `respond` can answer events differently. */
export function pretendEndpoint(respond: (r: Received) => Response | Promise<Response> = () => new Response("ok")) {
  const received: Received[] = [];
  const inits: RequestInit[] = [];
  const resolve = vi.spyOn(network, "resolve").mockResolvedValue(["93.184.215.14"]);
  const fetch = vi.spyOn(network, "fetch").mockImplementation(async (url, init) => {
    const raw = String(init.body);
    const r: Received = { url, headers: init.headers as Record<string, string>, raw, body: JSON.parse(raw) };
    received.push(r);
    inits.push(init);
    if (r.body.type === "verification") return Response.json({ challenge: r.body.challenge });
    return respond(r);
  });
  return { received, inits, resolve, fetch, events: () => received.filter((r) => r.body.type === undefined) };
}

export const newSecret = () => `whsec_${btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))}`;

/** Checks a delivery as a receiver would, with its own code rather than ours. */
export async function signedBy(r: Received, secret: string): Promise<boolean> {
  const key = Uint8Array.from(atob(secret.slice("whsec_".length)), (c) => c.charCodeAt(0));
  const cryptoKey = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const text = new TextEncoder().encode(`${r.headers["webhook-id"]}.${r.headers["webhook-timestamp"]}.${r.raw}`);
  for (const signature of (r.headers["webhook-signature"] ?? "").split(" ")) {
    if (await crypto.subtle.verify("HMAC", cryptoKey, Uint8Array.from(atob(signature.slice(3)), (c) => c.charCodeAt(0)), text)) return true;
  }
  return false;
}

export const poll = (c: Connection, name: string, params: Record<string, unknown> = {}) => rpc(c.accessToken, "events/poll", { name, ...params }, name);
export const subscribe = (c: Connection, name: string, delivery: { url: string; secret: string; mode?: string }, params: Record<string, unknown> = {}) =>
  rpc(c.accessToken, "events/subscribe", { name, delivery: { mode: "webhook", ...delivery }, ...params }, name);
export const unsubscribe = (c: Connection, name: string, url: string) => rpc(c.accessToken, "events/unsubscribe", { name, delivery: { url } }, name);
