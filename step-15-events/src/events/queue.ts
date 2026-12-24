import { env } from "cloudflare:workers";
import { z } from "zod";
import { companyEvents } from "../state/company-events-stub";
import { type TenantEnvelope, tenantEnvelopeSchema } from "../tenant/keys";
import { safeErrorSummary } from "../tools/errors";

/**
 * The messages on the events queue, and the PRODUCER side. The consumer is
 * src/events/consumer.ts.
 *
 * Messages carry IDs only. The event itself is read from Neon when it is sent,
 * under the subscriber's own company, so no customer name waits in a queue and
 * a mixed-up message can't show one company another's event.
 */

/** The queues this Worker consumes. The step number keeps later steps off them. */
export const EVENTS_QUEUE = "learn-mcp-step-15-events";
export const EVENTS_DLQ = "learn-mcp-step-15-events-dlq";

export const eventMessageSchema = z.discriminatedUnion("kind", [
  /** "This company has new events." The envelope names whoever caused them. */
  z.strictObject({ kind: z.literal("publish"), tenant: tenantEnvelopeSchema }),
  /** "Send this one." The envelope names the SUBSCRIBER, whose membership is checked again before sending. */
  z.strictObject({ kind: z.literal("deliver"), tenant: tenantEnvelopeSchema, deliveryId: z.uuid() }),
]);
export type EventMessage = z.infer<typeof eventMessageSchema>;

export async function sendPublish(tenant: TenantEnvelope): Promise<void> {
  await env.EVENTS.send({ kind: "publish", tenant } satisfies EventMessage, { contentType: "json" });
}

/** Queues deliveries, 100 at a time (the most one sendBatch takes). */
export async function sendDeliveries(messages: { tenant: TenantEnvelope; deliveryId: string }[]): Promise<void> {
  for (let i = 0; i < messages.length; i += 100) {
    await env.EVENTS.sendBatch(messages.slice(i, i + 100).map((m) => ({ body: { kind: "deliver", ...m } satisfies EventMessage, contentType: "json" as const })));
  }
}

/**
 * Call BEFORE a transaction that may write events: it sets the company
 * object's alarm for about two minutes later, which looks for events nobody
 * published. That covers the one gap an outbox leaves: the order commits, and
 * then the queue send fails or the Worker stops.
 *
 * If setting it fails, the order still goes ahead. The event is safe in the
 * table, and the company's next order publishes it too.
 */
export async function armSweep(tenant: TenantEnvelope): Promise<void> {
  try {
    await companyEvents(tenant).armSweep(tenant);
  } catch (error) {
    console.error(JSON.stringify({ event: "events_sweep_not_armed", orgId: tenant.orgId, requestId: tenant.requestId, ...safeErrorSummary(error) }));
  }
}

/** Call AFTER the commit. It never throws: the order is saved, so its answer must not depend on the queue. */
export async function publishSoon(tenant: TenantEnvelope): Promise<void> {
  try {
    await sendPublish(tenant);
  } catch (error) {
    console.error(JSON.stringify({ event: "events_publish_not_queued", orgId: tenant.orgId, requestId: tenant.requestId, ...safeErrorSummary(error) }));
  }
}
