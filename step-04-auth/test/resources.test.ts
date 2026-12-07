import { beforeAll, describe, expect, it } from "vitest";
import { type RpcReply, rpc as send } from "./helpers/mcp";
import { signUpAndConnect } from "./helpers/oauth";

// /mcp needs a token now: sign up and connect once, through the real OAuth flow.
let token: string;
beforeAll(async () => {
  token = (await signUpAndConnect()).accessToken;
});

/** One request, one reply (plain JSON or a one-event SSE stream). */
function rpc(method: string, params: Record<string, unknown>, name?: string): Promise<RpcReply> {
  return send(token, method, params, name);
}

async function createNote(customer: string, text: string): Promise<string> {
  const reply = await rpc("tools/call", { name: "create_note", arguments: { customer, kind: "call", text } }, "create_note");
  return ((reply.result?.structuredContent as { note: { id: string } }).note).id;
}

describe("notes as note://{id} resources", () => {
  it("lists the template, then each note as a resource", async () => {
    const templates = await rpc("resources/templates/list", {});
    const list = templates.result?.resourceTemplates as { uriTemplate: string }[];
    expect(list.map((t) => t.uriTemplate)).toContain("note://{id}");

    const id = await createNote("Lahore Traders", "Asked for a 5% discount on bulk orders.");
    const listed = await rpc("resources/list", {});
    const resources = listed.result?.resources as { uri: string; title: string; mimeType: string }[];
    const entry = resources.find((r) => r.uri === `note://${id}`);
    expect(entry?.title).toContain("Lahore Traders");
    expect(entry?.mimeType).toBe("text/plain");
  });

  it("reads a note's text, marked private and uncached", async () => {
    const id = await createNote("Quetta Mart", "Wants delivery moved to Mondays.");
    // resources/read repeats the URI in the Mcp-Name header.
    const read = await rpc("resources/read", { uri: `note://${id}` }, `note://${id}`);
    const contents = read.result?.contents as { uri: string; text: string }[];
    expect(contents[0]?.uri).toBe(`note://${id}`);
    expect(contents[0]?.text).toContain("Customer: Quetta Mart");
    expect(contents[0]?.text).toContain("Wants delivery moved to Mondays.");
    expect(read.result?.cacheScope).toBe("private");
    expect(read.result?.ttlMs).toBe(0);
  });

  it("returns a not-found error, not empty contents, for a missing note", async () => {
    for (const uri of ["note://n_000000000000000", "note://not-an-id"]) {
      const read = await rpc("resources/read", { uri }, uri);
      expect(read.result).toBeUndefined();
      expect(read.error?.code).toBe(-32602);
    }
  });

  // The list_changed notification itself is checked by hand with two curl
  // commands against `npm run dev` instead: the test runner does not
  // let one test request read a stream another request writes to, so an
  // open subscriptions/listen stream can't be watched from here.
});
