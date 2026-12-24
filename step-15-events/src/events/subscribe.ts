import type { z } from "zod";
import { forTenant } from "../db/tenant";
import { subscriptionId } from "../state/company-events";
import { companyEvents } from "../state/company-events-stub";
import { userState } from "../state/user-state-stub";
import { getTenant } from "../tenant/context";
import { tenantEnvelope } from "../tenant/keys";
import { readEvents } from "./outbox";
import { EVENT_ERRORS, eventError, fromCursor, type HandlerContext, invalid, requireEvent, type subscribeParams, toCursor, type unsubscribeParams } from "./protocol";
import { sendDeliveries } from "./queue";
import { checkUrl, secretBytes, verifyEndpoint } from "./webhook";

/** The most old events a new webhook subscription is sent. A client with a longer gap can use events/poll. */
const MAX_REPLAY = 100;

/**
 * events/subscribe: "send this event to this address". The same call again
 * renews the subscription. The company and user come from the token, and the
 * subscription is stored in that company's object under that user.
 */
export async function subscribe(ctx: HandlerContext, params: z.infer<typeof subscribeParams>) {
  const event = requireEvent(params.name, params.arguments);
  const { mode = "webhook", secret } = params.delivery;
  if (mode !== "webhook") throw eventError(EVENT_ERRORS.unsupported, "events/subscribe is for webhook delivery. To poll, call events/poll.", { feature: "deliveryMode", value: mode });
  const checked = checkUrl(params.delivery.url);
  if (!checked.ok) throw invalid(checked.problem);
  if (!secretBytes(secret)) throw invalid('delivery.secret must be "whsec_" followed by 24 to 64 random bytes in base64.');
  const after = fromCursor(params.cursor);

  const tenant = getTenant(ctx);
  // Each new address makes this server send a request, so subscribing counts
  // towards the same limit of 20 changes a minute as the write tools (step 11).
  const { stub: user, owner } = userState(tenant);
  const allowed = await user.checkWriteLimit(owner);
  if ("refused" in allowed) throw new Error("The user's object refused its owner.");
  if (!allowed.allowed) {
    throw eventError(EVENT_ERRORS.resourceExhausted, `Too many changes in the last minute. Try again in ${allowed.retryAfterSeconds} seconds.`, { limit: "changes_per_minute" });
  }

  const key = { event: event.name, arguments: event.arguments, url: checked.url };
  const company = companyEvents(tenant);

  // The address must agree first, unless it already has for this user.
  if (!(await company.isVerified(owner, key.url))) {
    const verified = await verifyEndpoint({ url: key.url, subscriptionId: await subscriptionId(owner, key), secret });
    if (!verified.ok) {
      throw eventError(EVENT_ERRORS.callbackEndpoint, "The webhook address could not be verified: it must answer our challenge over public https, without a redirect.", { reason: verified.error });
    }
    await company.setVerified(owner, key.url);
  }

  // Where to start: from now, or from the client's bookmark.
  const start = await forTenant(ctx, (db, { orgId }) => readEvents(db, orgId, event.name, { after, maxAgeMs: params.maxAgeMs ?? undefined }, MAX_REPLAY), { readOnly: true });
  const startSeq = after === null || start.hasMore || after > start.next ? start.next : after;
  const saved = await company.subscribe(owner, { ...key, secret, ttlMs: params.ttlMs, startSeq });
  if ("refused" in saved || "unverified" in saved) throw new Error("The company's object refused the subscription.");
  if ("limit" in saved) {
    throw eventError(EVENT_ERRORS.resourceExhausted, `You already have ${saved.limit} webhook subscriptions. End one first, or let it expire.`, { limit: "subscriptions", max: saved.limit });
  }

  // Events that were published before the subscription existed have no delivery
  // yet. They are read only now, AFTER it was saved: an event that arrives in
  // between is then found here, by the publisher, or by both, and never by
  // neither. The ledger keeps one delivery if both find it.
  let found: { seqs: number[]; upTo: number } | null = null;
  if (saved.backfillAfter !== null) {
    const from = { after: saved.backfillAfter, maxAgeMs: params.maxAgeMs ?? undefined };
    const page = await forTenant(ctx, (db, { orgId }) => readEvents(db, orgId, event.name, from, MAX_REPLAY * 5), { readOnly: true });
    found = { seqs: page.events.map((e) => e.seq), upTo: page.next };
  }
  const waiting = await company.backfill(owner, saved.id, found);
  await sendDeliveries(waiting.map((deliveryId) => ({ tenant: tenantEnvelope(tenant), deliveryId })));

  return {
    id: saved.id,
    refreshBefore: new Date(saved.expiresAt).toISOString(),
    cursor: toCursor(saved.cursor),
    // A live subscription goes on from where it was, whatever cursor came with the renewal.
    truncated: !saved.renewed && (start.truncated || start.hasMore),
    ...(saved.renewed && { deliveryStatus: saved.status }),
  };
}

/** events/unsubscribe: ends the caller's own subscription. Somebody else's looks exactly like none at all. */
export async function unsubscribe(ctx: HandlerContext, params: z.infer<typeof unsubscribeParams>): Promise<void> {
  const event = requireEvent(params.name, params.arguments);
  const tenant = getTenant(ctx);
  const checked = checkUrl(params.delivery.url);
  const ended = checked.ok && (await companyEvents(tenant).unsubscribe({ orgId: tenant.orgId, userId: tenant.userId }, { event: event.name, arguments: event.arguments, url: checked.url }));
  if (!ended) throw eventError(EVENT_ERRORS.notFound, "You have no such subscription. It may have expired.", { kind: "subscription" });
}
