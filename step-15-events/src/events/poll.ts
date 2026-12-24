import type { z } from "zod";
import { forTenant } from "../db/tenant";
import { readEvents } from "./outbox";
import { fromCursor, type HandlerContext, type pollParams, requireEvent, toCursor } from "./protocol";

const DEFAULT_EVENTS = 50;
const MAX_EVENTS = 100;
/** How long a client should wait before asking again. Each poll reads Neon, so not too often. */
export const NEXT_POLL_MS = 60_000;

/**
 * events/poll: the caller's company's events after a cursor. Nothing is
 * remembered per client. The bookmark travels with the request, so any copy of
 * the Worker can answer, and the company comes from the token as for every tool.
 */
export async function pollEvents(ctx: HandlerContext, params: z.infer<typeof pollParams>) {
  const event = requireEvent(params.name, params.arguments);
  const from = { after: fromCursor(params.cursor), maxAgeMs: params.maxAgeMs ?? undefined };
  const limit = Math.min(params.maxEvents ?? DEFAULT_EVENTS, MAX_EVENTS);
  const page = await forTenant(ctx, (db, { orgId }) => readEvents(db, orgId, event.name, from, limit), { readOnly: true });
  return {
    events: page.events.map((e) => e.occurrence),
    cursor: toCursor(page.next),
    truncated: page.truncated,
    hasMore: page.hasMore,
    nextPollMs: NEXT_POLL_MS,
  };
}
