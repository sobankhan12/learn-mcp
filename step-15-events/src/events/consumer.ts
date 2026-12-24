import { authFromEnv } from "../auth/auth";
import { forTenant } from "../db/tenant";
import { type QueueMessage, retryDelaySeconds } from "../imports/consumer";
import { companyEvents } from "../state/company-events-stub";
import { backgroundContext, resolveWorkTenant, serviceContext } from "../tenant/context";
import type { TenantEnvelope } from "../tenant/keys";
import { safeErrorSummary } from "../tools/errors";
import { markPublished, readEvent, readUnpublished } from "./outbox";
import { toCursor } from "./protocol";
import { armSweep, type EventMessage, eventMessageSchema, EVENTS_DLQ, EVENTS_QUEUE, sendDeliveries } from "./queue";
import { post } from "./webhook";

/**
 * The CONSUMERS of the events queue and its dead-letter queue (step 15).
 *
 *   publish: outbox rows -> one "deliver" message per event and subscriber
 *   deliver: check the subscriber is still a member, sign, POST
 *
 * A slow or broken webhook only ever holds up its own message. Queues deliver
 * at least once, so both kinds can run twice: publishing again adds no new
 * deliveries, and a finished delivery is skipped (CompanyEvents' ledger).
 *
 * What retries: anything thrown (Neon, D1, a Durable Object or the queue
 * failing) and a webhook that didn't accept the event. After 4 tries, about
 * 30, 60 and 120 seconds apart, the message goes to the dead-letter queue.
 */

type Result = "acked" | "retried";
/** How a handler ends without throwing: done, or try again (after so many seconds). */
type Next = { retry: false } | { retry: true; delaySeconds?: number };
const DONE: Next = { retry: false };

/** How many events one round of publishing takes. */
const PUBLISH_BATCH = 50;

/** The main queue. Messages of a batch run side by side, so one slow endpoint doesn't delay the others. */
export function consumeEventBatch(messages: readonly QueueMessage[], env: Env): Promise<Result[]> {
  return Promise.all(
    messages.map((message) =>
      settle(message, EVENTS_QUEUE, async (work) => {
        if (work.kind === "deliver") return deliver(work.tenant, work.deliveryId, env);
        await publish(work.tenant);
        return DONE;
      }),
    ),
  );
}

/** The dead-letter queue: messages whose tries ran out. */
export function consumeEventDeadLetters(messages: readonly QueueMessage[]): Promise<Result[]> {
  return Promise.all(
    messages.map((message) =>
      settle(message, EVENTS_DLQ, async (work) => {
        if (work.kind === "deliver") {
          // Given up on. The event stays in the outbox, so the client can still get it with a cursor.
          await companyEvents(work.tenant).finish(ownerOf(work.tenant), work.deliveryId, { result: "abandoned", error: null });
        } else {
          // Nothing is lost: the events are still marked unpublished, so look again in two minutes.
          await armSweep(work.tenant);
        }
        log("events_dead_letter", work.tenant, { kind: work.kind, ...(work.kind === "deliver" && { deliveryId: work.deliveryId }) });
        return DONE;
      }),
    ),
  );
}

/** Acks when the work is done, retries with a growing delay when it isn't. */
async function settle(message: QueueMessage, queue: string, handle: (work: EventMessage) => Promise<Next>): Promise<Result> {
  const parsed = eventMessageSchema.safeParse(message.body);
  if (!parsed.success) {
    // The same message can never pass, so it is dropped. Its contents aren't logged.
    console.error(JSON.stringify({ event: "event_message_invalid", queue, messageId: message.id }));
    message.ack();
    return "acked";
  }
  let next: Next;
  try {
    next = await handle(parsed.data);
  } catch (error) {
    const { orgId, requestId } = parsed.data.tenant;
    console.error(JSON.stringify({ event: "event_message_failed", queue, kind: parsed.data.kind, orgId, requestId, attempts: message.attempts, ...safeErrorSummary(error) }));
    next = { retry: true };
  }
  if (!next.retry) {
    message.ack();
    return "acked";
  }
  message.retry({ delaySeconds: next.delaySeconds ?? retryDelaySeconds(message.attempts) });
  return "retried";
}

const log = (event: string, tenant: TenantEnvelope, extra: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ event, orgId: tenant.orgId, requestId: tenant.requestId, ...extra }));

const ownerOf = (tenant: TenantEnvelope) => ({ orgId: tenant.orgId, userId: tenant.userId });

/**
 * Hands every unpublished event of one company to its subscribers. It runs as
 * the system, with no person's rights: a saved order stays news even if the
 * person who saved it has since left. It sends nothing out itself.
 */
async function publish(tenant: TenantEnvelope): Promise<void> {
  const ctx = await serviceContext(tenant);
  for (;;) {
    const events = await readUnpublished(ctx, PUBLISH_BATCH);
    if (events.length === 0) return;
    const deliveries = await companyEvents(tenant).fanOut(tenant.orgId, events);
    const requestOf = new Map(events.map((e) => [e.seq, e.requestId]));
    await sendDeliveries(
      deliveries.map((d) => ({
        deliveryId: d.deliveryId,
        // Same company, the SUBSCRIBER as the user, and the request that caused the event.
        tenant: { orgId: tenant.orgId, userId: d.userId, requestId: requestOf.get(d.seq) ?? tenant.requestId },
      })),
    );
    // Marked last. If anything above fails, the message runs again and the
    // ledger recognises what was already handed over.
    await markPublished(ctx, events.map((e) => e.seq));
    log("events_published", tenant, { actor: "system", events: events.length, deliveries: deliveries.length });
    if (events.length < PUBLISH_BATCH) return;
  }
}

/** Sends one event to one webhook. */
async function deliver(envelope: TenantEnvelope, deliveryId: string, env: Env): Promise<Next> {
  const owner = ownerOf(envelope);
  const company = companyEvents(envelope);
  const claim = await company.claim(owner, deliveryId);
  if (claim.state === "gone") return DONE;
  if (claim.state === "busy") return { retry: true, delaySeconds: 60 };

  // Is the subscriber still in this company, NOW? Read from D1 right before
  // sending, never from the message: they may have been removed since.
  const found = await resolveWorkTenant(authFromEnv(env), envelope);
  if (!found.ok) {
    if (found.reason === "database_unbound") throw new Error("The company's database binding is not bound in this Worker.");
    // No longer a member (or with a role we don't know): end every
    // subscription they have here and say so, with no event data.
    const farewells = await company.endUser(owner);
    await Promise.all(farewells.map((message) => post(message)));
    log("event_subscriber_removed", envelope, { actor: "system", subscriptions: farewells.length });
    return DONE;
  }

  // Read as the subscriber: row-level security allows only their own company's events.
  const event = await forTenant(backgroundContext(found.tenant), (db, { orgId }) => readEvent(db, orgId, claim.seq), { readOnly: true });
  const message = event && (await company.sign(owner, deliveryId, JSON.stringify({ ...event.occurrence, cursor: toCursor(claim.cursor) })));
  if (!message) {
    await company.finish(owner, deliveryId, { result: "abandoned", error: null });
    return DONE;
  }

  const sent = await post(message);
  if (sent.ok) {
    await company.finish(owner, deliveryId, { result: "delivered" });
    log("event_delivered", envelope, { deliveryId });
    return DONE;
  }
  // Only our own word for the error is kept, never what the endpoint said.
  await company.finish(owner, deliveryId, { result: sent.permanent ? "abandoned" : "failed", error: sent.error });
  log("event_delivery_failed", envelope, { deliveryId, error: sent.error, permanent: sent.permanent });
  return sent.permanent ? DONE : { retry: true };
}
