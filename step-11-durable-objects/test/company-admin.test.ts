import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { mcpRequest, readReply, rpc } from "./helpers/mcp";
import { browserCall, type Connection, refresh, signUpAndConnect, signUpBrowser } from "./helpers/oauth";

/**
 * Step 7, prompt 5: company settings (Neon + KV cache), list_my_companies,
 * and admin-only invite_member and remove_member.
 *
 *   ada:  admin of her company A
 *   max:  a member of A (and admin of his own personal company)
 *   cleo: admin of another company C
 */

interface ToolResult {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
}

async function callTool(c: Connection, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const reply = await rpc(c.accessToken, "tools/call", { name, arguments: args }, name);
  expect(reply.error).toBeUndefined();
  return reply.result as unknown as ToolResult;
}

const text = (r: ToolResult) => r.content.map((c) => c.text).join("\n");

function expectForbidden(result: ToolResult) {
  expect(result.isError).toBe(true);
  expect(text(result)).toContain("Forbidden (403)");
  expect(result.structuredContent).toEqual({ error: "forbidden", requiredRole: "admin" });
}

let ada: Connection;
let max: Connection;
let cleo: Connection;

beforeAll(async () => {
  ada = await signUpAndConnect();
  max = await signUpAndConnect({ join: { orgId: ada.orgId, role: "member" } });
  cleo = await signUpAndConnect();
});

describe("list_my_companies", () => {
  it("lists the user's companies, marks this connection's, and says to reconnect to switch", async () => {
    const result = await callTool(max, "list_my_companies");
    const companies = result.structuredContent?.companies as { name: string; role: string; current: boolean }[];
    expect(companies).toHaveLength(2);
    expect(companies.filter((c) => c.current)).toEqual([expect.objectContaining({ role: "member", current: true })]);
    expect(companies.find((c) => !c.current)?.role).toBe("admin");
    expect(text(result)).toMatch(/reconnect/i);
    // It shows names and roles only, never IDs a model could try to pass back.
    expect(JSON.stringify(result.structuredContent)).not.toContain(ada.orgId);
  });

  it("no tool switches the company a token speaks for", async () => {
    const tools = (await rpc(max.accessToken, "tools/list", {})).result?.tools as { name: string }[];
    expect(tools.map((t) => t.name).filter((n) => /switch|set_active|select_company|change_company/i.test(n))).toEqual([]);
  });
});

describe("company settings", () => {
  const key = (orgId: string) => `org:${orgId}:settings`;

  it("says a new company has no settings yet, instead of inventing defaults", async () => {
    const result = await callTool(max, "get_company_settings");
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("no settings yet");
  });

  it("lets only admins change them", async () => {
    expectForbidden(await callTool(max, "update_company_settings", { currency: "USD" }));
  });

  it("needs all three the first time, then saves, caches per company and clears the cache on update", async () => {
    const partial = await callTool(ada, "update_company_settings", { currency: "PKR" });
    expect(partial.isError).toBe(true);
    expect(text(partial)).toContain("fiscal_year_start_month, sales_threshold");

    const saved = await callTool(ada, "update_company_settings", { currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 250000 });
    expect(saved.isError, text(saved)).not.toBe(true);
    expect(saved.structuredContent).toMatchObject({ currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 250000 });

    // A member reads them; the first read fills the cache under the company's key.
    expect((await callTool(max, "get_company_settings")).structuredContent).toMatchObject({ currency: "PKR", sales_threshold: 250000 });
    expect(await env.SETTINGS_CACHE.get(key(ada.orgId), "json")).toMatchObject({ currency: "PKR" });

    // An update deletes the cached copy, so the next read sees the new value.
    await callTool(ada, "update_company_settings", { sales_threshold: 300000.5 });
    expect(await env.SETTINGS_CACHE.get(key(ada.orgId))).toBeNull();
    expect((await callTool(max, "get_company_settings")).structuredContent).toMatchObject({ currency: "PKR", sales_threshold: 300000.5 });
  });

  it("never serves one company's settings to another, cached or not", async () => {
    // A's settings are cached now; C still has none.
    expect(await env.SETTINGS_CACHE.get(key(ada.orgId))).not.toBeNull();
    const result = await callTool(cleo, "get_company_settings");
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain("300000");
    expect(await env.SETTINGS_CACHE.get(key(cleo.orgId))).toBeNull();
  });

  it("ignores a cached copy that doesn't parse, and reads Neon", async () => {
    await env.SETTINGS_CACHE.put(key(ada.orgId), JSON.stringify({ currency: "XXXX" }));
    expect((await callTool(ada, "get_company_settings")).structuredContent).toMatchObject({ currency: "PKR" });
  });

  it("refuses bad values with messages the model can act on", async () => {
    for (const [args, message] of [
      [{ currency: "rupees" }, "ISO 4217"],
      [{ fiscal_year_start_month: 13 }, "12 (December)"],
      [{ sales_threshold: -5 }, "can't be negative"],
      [{}, "at least one"],
      [{ currency: "PKR", org_id: cleo.orgId }, "org_id"],
    ] as const) {
      const result = await callTool(ada, "update_company_settings", args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
      expect(text(result), JSON.stringify(args)).toContain(message);
    }
  });
});

describe("invite_member and accepting an invitation", () => {
  it("is admin only", async () => {
    expectForbidden(await callTool(max, "invite_member", { email: "someone@example.com" }));
  });

  it("refuses to invite someone already in the company", async () => {
    const result = await callTool(ada, "invite_member", { email: max.email });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("already a member");
  });

  it("returns an accept link, renews instead of duplicating, and only a verified matching email can accept", async () => {
    const email = `invitee-${crypto.randomUUID()}@example.com`;
    const first = await callTool(ada, "invite_member", { email: email.toUpperCase() });
    expect(first.isError, text(first)).not.toBe(true);
    const acceptUrl = new URL(first.structuredContent?.accept_url as string);
    expect(acceptUrl.pathname).toBe("/accept-invitation");
    const invitationId = acceptUrl.searchParams.get("id") as string;
    expect(first.structuredContent).toMatchObject({ email, role: "member", reused: false });
    expect(text(first)).toContain("sends no email");

    const again = await callTool(ada, "invite_member", { email, role: "admin" });
    expect(again.structuredContent).toMatchObject({ reused: true, role: "admin" });
    expect(new URL(again.structuredContent?.accept_url as string).searchParams.get("id")).toBe(invitationId);

    // The accept page itself is served, with no caching and no framing.
    const pageResponse = await exports.default.fetch(acceptUrl.toString());
    expect(pageResponse.status).toBe(200);
    expect(pageResponse.headers.get("x-frame-options")).toBe("DENY");

    // Someone else, signed in, can't take it, even with a verified email.
    const stranger = await signUpBrowser(`stranger-${crypto.randomUUID()}@example.com`);
    await env.DB.prepare('UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?').bind(stranger.userId).run();
    expect((await browserCall(stranger.cookie, "/organization/accept-invitation", { invitationId })).status).toBe(403);

    // The invited address, but not verified: refused (the server sends no
    // email, so anyone could sign up as that address).
    const invitee = await signUpBrowser(email);
    const unverified = await browserCall(invitee.cookie, "/organization/accept-invitation", { invitationId });
    expect(unverified.status).toBe(403);

    // Verified (by the operator, or later by an identity provider): accepted.
    await env.DB.prepare('UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?').bind(invitee.userId).run();
    const accepted = await browserCall(invitee.cookie, "/organization/accept-invitation", { invitationId });
    expect(accepted.status, await accepted.clone().text()).toBe(200);

    const member = await env.DB.prepare('SELECT "role" FROM "member" WHERE "userId" = ? AND "organizationId" = ?').bind(invitee.userId, ada.orgId).first();
    expect(member).toEqual({ role: "admin" });

    // An accepted invitation can't be used again.
    expect((await browserCall(invitee.cookie, "/organization/accept-invitation", { invitationId })).status).toBe(400);
  });
});

describe("remove_member", () => {
  it("is admin only", async () => {
    expectForbidden(await callTool(max, "remove_member", { email: ada.email }));
  });

  it("won't remove the caller, and treats an outsider like a stranger", async () => {
    const self = await callTool(ada, "remove_member", { email: ada.email });
    expect(self.isError).toBe(true);
    expect(text(self)).toContain("can't remove yourself");

    // cleo has an account, but not in A: the same answer as no account at all.
    const outsider = await callTool(ada, "remove_member", { email: cleo.email });
    const nobody = await callTool(ada, "remove_member", { email: "nobody-at-all@example.com" });
    expect(text(outsider)).toBe(text(nobody).replace("nobody-at-all@example.com", cleo.email));
  });

  it("cuts a removed member off on their next call, and their refresh token no longer works", async () => {
    const leaver = await signUpAndConnect({ join: { orgId: ada.orgId, role: "member" } });
    expect((await callTool(leaver, "get_sales_summary", { group_by: "month" })).isError).not.toBe(true);

    const removed = await callTool(ada, "remove_member", { email: leaver.email });
    expect(removed.isError, text(removed)).not.toBe(true);
    expect(removed.structuredContent).toMatchObject({ email: leaver.email });
    expect(removed.structuredContent?.revoked_tokens).toBeGreaterThanOrEqual(1);

    // The same, still-unexpired access token: refused before any tool runs.
    const response = await exports.default.fetch(mcpRequest(leaver.accessToken, "tools/list", {}));
    expect(response.status).toBe(403);
    expect((await readReply(response)).error?.message).toContain("no longer a member");

    // And the app can't quietly get a new token for this company.
    const refreshed = await refresh(leaver);
    expect(refreshed.status).toBeGreaterThanOrEqual(400);

    // Their personal company is untouched.
    const personal = await env.DB.prepare('SELECT count(*) AS n FROM "member" WHERE "userId" = ?').bind(leaver.userId).first<{ n: number }>();
    expect(personal?.n).toBe(1);
  });

  it("a member's refresh token keeps working while they are still a member (control)", async () => {
    const stayer = await signUpAndConnect({ join: { orgId: ada.orgId, role: "member" } });
    expect((await refresh(stayer)).status).toBe(200);
  });
});
