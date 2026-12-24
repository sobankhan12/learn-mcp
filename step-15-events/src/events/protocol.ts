import { ProtocolError, ProtocolErrorCode, type ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { safeErrorSummary } from "../tools/errors";
import { EVENTS, type EventName, isEventName } from "./definitions";

/**
 * The wire shapes and errors of the MCP Events extension (Beta):
 * https://github.com/modelcontextprotocol/ext-events/blob/main/specification/beta/events/events.mdx
 *
 * Why our own code: the MCP SDK we use (2.4.0) has no Events support, so we
 * register its methods ourselves, as src/tasks/extension.ts does for Tasks.
 */
export const EVENTS_EXTENSION_ID = "io.modelcontextprotocol/events";

/** The error codes the extension adds. InvalidParams (-32602) is JSON-RPC's own. */
export const EVENT_ERRORS = { notFound: -32023, resourceExhausted: -32025, unsupported: -32026, callbackEndpoint: -32027 } as const;

export type HandlerContext = Pick<ServerContext, "http">;

const name = z.string().min(1).max(128);
const args = z.record(z.string(), z.unknown()).nullish();
/** Absent and null mean the same: start from now. */
const cursor = z.string().max(200).nullish();
const maxAgeMs = z.number().int().nonnegative().nullish();
const url = z.string().min(1).max(4_096);

export const pollParams = z.object({ name, arguments: args, cursor, maxAgeMs, maxEvents: z.number().int().positive().nullish() });
export const subscribeParams = z.object({
  name,
  arguments: args,
  cursor,
  maxAgeMs,
  // The mode is checked in the handler, so another mode gets "unsupported" rather than "malformed".
  delivery: z.object({ mode: z.string().max(40).optional(), url, secret: z.string().max(200) }),
  ttlMs: z.number().int().positive().nullish(),
});
export const unsubscribeParams = z.object({ name, arguments: args, delivery: z.object({ url }) });
export const streamParams = z.object({ name });

export const invalid = (message: string) => new ProtocolError(ProtocolErrorCode.InvalidParams, message);
export const eventError = (code: (typeof EVENT_ERRORS)[keyof typeof EVENT_ERRORS], message: string, data: Record<string, unknown>) => new ProtocolError(code, message, data);

/** The event type and its checked arguments, or the error to send. */
export function requireEvent(name: string, args: Record<string, unknown> | null | undefined): { name: EventName; arguments: Record<string, unknown> } {
  if (!isEventName(name)) throw eventError(EVENT_ERRORS.notFound, "Unknown event. Call events/list for the events this server has.", { kind: "event" });
  const parsed = EVENTS[name].arguments.safeParse(args ?? {});
  if (!parsed.success) throw invalid(`${name} takes no arguments.`);
  return { name, arguments: parsed.data };
}

/**
 * A cursor is the event's number as text. Clients treat it as opaque. It
 * needn't be secret: it says nothing about a company, and is only ever
 * compared with the caller's own company's events.
 */
export const toCursor = (seq: number) => String(seq);
export function fromCursor(cursor: string | null | undefined): number | null {
  if (cursor == null) return null;
  if (!/^\d{1,15}$/.test(cursor)) throw invalid("Unknown cursor. Send the cursor from the last answer, or null to start from now.");
  return Number(cursor);
}

/**
 * Lets the extension's own errors through. Anything else (Neon, a Durable
 * Object or the queue failing) becomes a plain internal error; its details go to the log.
 */
export async function safely<T>(method: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ProtocolError) throw error;
    console.error(JSON.stringify({ event: "event_method_failed", method, ...safeErrorSummary(error) }));
    throw new ProtocolError(ProtocolErrorCode.InternalError, `${method} can't be done just now. Try again in a few seconds.`);
  }
}

// ---- The Mcp-Name header ------------------------------------------------------

const NAMED_METHODS = new Set(["events/poll", "events/stream", "events/subscribe", "events/unsubscribe"]);

/**
 * On these methods the client must repeat the event's name in the Mcp-Name
 * header, so a gateway can route on it without reading the body. If the two
 * could differ, a gateway's rule for one event could be passed with another.
 * The SDK checks this for the methods it knows, so we check it for ours: the
 * 400 to send, or null when all is well. Clients of the older protocol
 * versions don't send these headers and aren't checked.
 */
export async function eventHeaderProblem(request: Request): Promise<Response | null> {
  if (request.method !== "POST" || !NAMED_METHODS.has(request.headers.get("mcp-method")?.trim() ?? "")) return null;
  let body: { id?: unknown; params?: { name?: unknown } } | null;
  try {
    body = await request.clone().json();
  } catch {
    return null; // not JSON: the MCP handler says so better
  }
  const inBody = body?.params?.name;
  // No name at all is the handler's to refuse, with a clearer message.
  if (typeof inBody !== "string" || decodeHeader(request.headers.get("mcp-name")) === inBody) return null;
  const id = typeof body?.id === "string" || typeof body?.id === "number" ? body.id : null;
  return Response.json({ jsonrpc: "2.0", error: { code: -32020, message: "The Mcp-Name header is missing or doesn't match params.name." }, id }, { status: 400 });
}

/** Names that aren't plain ASCII travel as =?base64?...?= . */
function decodeHeader(value: string | null): string | null {
  const text = value?.trim() ?? null;
  const encoded = text && /^=\?base64\?(.*)\?=$/i.exec(text)?.[1];
  if (!encoded) return text;
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}
