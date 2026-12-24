import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { listEventTypes } from "./definitions";
import { pollEvents } from "./poll";
import { EVENT_ERRORS, eventError, EVENTS_EXTENSION_ID, invalid, pollParams, requireEvent, safely, streamParams, subscribeParams, unsubscribeParams } from "./protocol";
import { subscribe, unsubscribe } from "./subscribe";

/**
 * Adds the Events extension to a server (step 15):
 *
 * 1. Declares it in the server's capabilities, twice: under `extensions`, as
 *    the spec says, and as a plain `events` key, where ChatGPT's docs look for
 *    it (it follows an earlier draft). Other clients ignore the extra key.
 * 2. Answers events/list (definitions.ts), events/poll (poll.ts), and
 *    events/subscribe and events/unsubscribe for webhooks (subscribe.ts).
 *
 * Call this before the server connects, like attachTasks.
 */
export function attachEvents(mcp: McpServer): void {
  const server = mcp.server;
  const capabilities = { extensions: { [EVENTS_EXTENSION_ID]: {} }, events: {} };
  server.registerCapabilities(capabilities);

  server.setRequestHandler("events/list", { params: listParams }, async (params) => {
    // Both event types fit on one page, so we never hand out a cursor.
    if (params?.cursor != null) throw invalid("Unknown cursor: events/list has only one page.");
    return { resultType: "complete", events: listEventTypes() };
  });

  server.setRequestHandler("events/poll", { params: pollParams }, async (params, ctx) => ({
    resultType: "complete",
    ...(await safely("events/poll", () => pollEvents(ctx, params))),
  }));

  server.setRequestHandler("events/subscribe", { params: subscribeParams }, async (params, ctx) => ({
    resultType: "complete",
    ...(await safely("events/subscribe", () => subscribe(ctx, params))),
  }));

  server.setRequestHandler("events/unsubscribe", { params: unsubscribeParams }, async (params, ctx) => {
    await safely("events/unsubscribe", () => unsubscribe(ctx, params));
    return { resultType: "complete" };
  });

  // Push isn't offered (EVENTS.md, part 2, section 7). Saying so beats "method not found".
  server.setRequestHandler("events/stream", { params: streamParams }, async ({ name }) => {
    requireEvent(name, null);
    throw eventError(EVENT_ERRORS.unsupported, "This server doesn't push events. Use events/poll or events/subscribe.", { feature: "deliveryMode", value: "push" });
  });
}

const listParams = z.object({ cursor: z.string().max(200).nullish() }).optional();
