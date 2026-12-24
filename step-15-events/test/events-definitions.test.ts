import { beforeAll, describe, expect, it } from "vitest";
import { EVENTS, eventData, isEventName, listEventTypes } from "../src/events/definitions";
import { rpc } from "./helpers/mcp";
import { type Connection, signUpAndConnect } from "./helpers/oauth";

/** The two event types (step 15, prompt 3): what they carry, and how a client finds them. */

const order = { order_id: "1042", order_number: "WEB-1042", customer: "Karachi Foods", total: 48_500 };
const reached = { month: "2026-12", total: 512_000, threshold: 500_000 };

describe("event payloads", () => {
  it("accept the documented fields", () => {
    expect(eventData("order.created", order)).toEqual(order);
    expect(eventData("sales.threshold_reached", reached)).toEqual(reached);
  });

  it("drop anything else, so personal data can't slip in", () => {
    const wholeRecord = { ...order, email: "buyer@example.com", org_id: "someone" };
    expect(eventData("order.created", wholeRecord)).toEqual(order);
  });

  it("refuse a missing or malformed field", () => {
    expect(() => eventData("order.created", { ...order, total: undefined as never })).toThrow();
    expect(() => eventData("sales.threshold_reached", { ...reached, month: "2026-13" })).toThrow();
  });

  it("know only their own names", () => {
    expect(isEventName("order.created")).toBe(true);
    expect(isEventName("toString")).toBe(false);
  });
});

describe("events/list", () => {
  let ada: Connection;
  beforeAll(async () => {
    ada = await signUpAndConnect();
  });

  it("is advertised in server/discover, for the spec and for ChatGPT", async () => {
    const reply = await rpc(ada.accessToken, "server/discover", {});
    const capabilities = reply.result?.capabilities as { extensions?: Record<string, unknown>; events?: unknown };
    expect(capabilities.extensions).toMatchObject({ "io.modelcontextprotocol/events": {}, "io.modelcontextprotocol/tasks": {} });
    expect(capabilities.events).toEqual({});
  });

  it("describes both events, and never asks for a company", async () => {
    const reply = await rpc(ada.accessToken, "events/list", {});
    expect(reply.error).toBeUndefined();
    const events = reply.result?.events as ReturnType<typeof listEventTypes>;
    expect(events.map((e) => e.name)).toEqual(Object.keys(EVENTS));
    for (const event of events) {
      expect(event.delivery).toEqual(["poll", "webhook"]);
      expect(event.inputSchema).toMatchObject({ type: "object", properties: {}, additionalProperties: false });
      // Open to new fields later, and every current one is explained.
      expect(event.payloadSchema.additionalProperties).toBeUndefined();
      for (const field of Object.values(event.payloadSchema.properties ?? {})) expect(field).toHaveProperty("description");
    }
    expect(JSON.stringify(events)).not.toMatch(/org_?id/i);
  });

  it("refuses a cursor it never gave out", async () => {
    const reply = await rpc(ada.accessToken, "events/list", { cursor: "x" });
    expect(reply.error?.code).toBe(-32602);
  });
});
