import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import type { TenantContext } from "../src/tenant/context";
import { tenantEnvelope, tenantEnvelopeSchema, tenantKey, tenantObjectName } from "../src/tenant/keys";
import { mcpRequest, readReply, rpc } from "./helpers/mcp";
import { type Connection, signUpAndConnect } from "./helpers/oauth";

/**
 * The tenant module (step 7, prompt 3): the company comes only from the
 * verified token, membership and role are re-read on every request, and
 * every name outside Postgres carries the company.
 */

const TENANT: TenantContext = {
  orgId: "orgA",
  userId: "user1",
  role: "member",
  tier: "shared",
  database: "HYPERDRIVE",
  requestId: "6f1c2b0e-8d3a-4f5b-9c7e-1a2b3c4d5e6f",
};

describe("tenantKey", () => {
  it("puts the company first", () => {
    expect(tenantKey(TENANT, "settings")).toBe("org:orgA:settings");
    expect(tenantKey(TENANT, "report", "2026-12")).toBe("org:orgA:report:2026-12");
  });

  it("gives two companies different keys for the same thing", () => {
    expect(tenantKey({ orgId: "orgB" }, "settings")).not.toBe(tenantKey(TENANT, "settings"));
  });

  it("refuses a part that could reach into another company's keys", () => {
    // "settings:org:orgB" would read as another prefix; ":" is never allowed.
    expect(() => tenantKey(TENANT, "x:org:orgB")).toThrow(/Unsafe key part/);
    expect(() => tenantKey(TENANT, "")).toThrow(/Unsafe key part/);
    expect(() => tenantKey(TENANT, "a/b")).toThrow(/Unsafe key part/);
  });

  it("refuses an unsafe company id and a key with no parts", () => {
    expect(() => tenantKey({ orgId: "orgA:user:x" }, "settings")).toThrow();
    expect(() => tenantKey({ orgId: "" }, "settings")).toThrow();
    expect(() => tenantKey(TENANT)).toThrow(/at least one part/);
  });
});

describe("tenantObjectName", () => {
  it("names per-user state by company and user", () => {
    expect(tenantObjectName(TENANT)).toBe("org:orgA:user:user1");
  });

  it("names company-wide state by company alone", () => {
    expect(tenantObjectName(TENANT, { scope: "company" })).toBe("org:orgA");
  });

  it("gives the same user in two companies two different objects", () => {
    expect(tenantObjectName({ orgId: "orgB", userId: "user1" })).not.toBe(tenantObjectName(TENANT));
  });

  it("refuses ids with a ':'", () => {
    expect(() => tenantObjectName({ orgId: "orgA", userId: "user1:x" })).toThrow();
    expect(() => tenantObjectName({ orgId: "org:A", userId: "user1" })).toThrow();
  });
});

describe("TenantEnvelope", () => {
  it("carries company, user and request id, and no role", () => {
    const envelope = tenantEnvelope(TENANT);
    expect(envelope).toEqual({ orgId: "orgA", userId: "user1", requestId: TENANT.requestId });
    // A role captured now could be stale when the work runs, so the handler
    // must re-read it; the envelope doesn't offer one to trust.
    expect("role" in envelope).toBe(false);
  });

  it("is checked when read back: extra or missing fields are refused", () => {
    expect(tenantEnvelopeSchema.safeParse({ ...tenantEnvelope(TENANT), role: "admin" }).success).toBe(false);
    expect(tenantEnvelopeSchema.safeParse({ orgId: "orgA", userId: "user1" }).success).toBe(false);
    expect(tenantEnvelopeSchema.safeParse({ orgId: "org:A", userId: "user1", requestId: TENANT.requestId }).success).toBe(false);
    expect(tenantEnvelopeSchema.safeParse(tenantEnvelope(TENANT)).success).toBe(true);
  });
});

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

function memberIds(result: ToolResult): string[] {
  return ((result.structuredContent?.members ?? []) as { userId: string }[]).map((m) => m.userId);
}

async function setRole(c: Connection, orgId: string, role: string) {
  await env.DB.prepare('UPDATE "member" SET "role" = ? WHERE "userId" = ? AND "organizationId" = ?').bind(role, c.userId, orgId).run();
}

describe("negative tests: who may touch which company", () => {
  // dana: admin of her company. eve: a member of dana's company.
  // frank: admin of another company.
  let dana: Connection;
  let eve: Connection;
  let frank: Connection;
  beforeAll(async () => {
    dana = await signUpAndConnect();
    eve = await signUpAndConnect({ join: { orgId: dana.orgId, role: "member" } });
    frank = await signUpAndConnect();
  });

  it("refuses a removed member's still-valid token on the very next call", async () => {
    // Works while eve is a member.
    expect((await callTool(eve, "get_sales_summary", { group_by: "month" })).isError).not.toBe(true);

    await env.DB.prepare('DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?').bind(eve.userId, dana.orgId).run();

    // Same token, signature and expiry still fine: refused because the
    // membership is gone, before any tool runs.
    for (const [method, params, name] of [
      ["tools/list", {}, undefined],
      ["tools/call", { name: "list_orders", arguments: {} }, "list_orders"],
    ] as const) {
      const response = await exports.default.fetch(mcpRequest(eve.accessToken, method, params, name));
      expect(response.status).toBe(403);
      expect((await readReply(response)).error?.message).toContain("no longer a member");
    }
  });

  it("refuses an admin tool to a demoted admin with the same token", async () => {
    expect((await callTool(dana, "list_company_members")).isError).not.toBe(true);

    await setRole(dana, dana.orgId, "member");
    try {
      const result = await callTool(dana, "list_company_members");
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({ error: "forbidden", requiredRole: "admin" });
      // Membership still lets the demoted admin use member tools in her company.
      expect((await callTool(dana, "get_sales_summary", { group_by: "month" })).isError).not.toBe(true);
    } finally {
      await setRole(dana, dana.orgId, "admin");
    }
  });

  it("ignores a tool argument that names another company or user", async () => {
    // Every spelling a model might try. The schemas don't have these fields,
    // so the SDK drops them; either way the token's company is the one used.
    const smuggled = {
      org_id: frank.orgId,
      orgId: frank.orgId,
      organizationId: frank.orgId,
      company: frank.orgId,
      tenant_id: frank.orgId,
      user_id: frank.userId,
      userId: frank.userId,
    };
    const result = await callTool(dana, "list_company_members", smuggled);
    if (!result.isError) {
      expect(memberIds(result)).toContain(dana.userId);
    }
    expect(memberIds(result)).not.toContain(frank.userId);
    expect(JSON.stringify(result)).not.toContain(frank.userId);
  });

  it("no tool accepts a company or user as input", async () => {
    const reply = await rpc(dana.accessToken, "tools/list", {});
    const tools = reply.result?.tools as { name: string; inputSchema: { properties?: Record<string, unknown> } }[];
    expect(tools.length).toBeGreaterThan(0);
    const forbidden = /^(org|orgs|organi[sz]ation|company|companies|tenant|user|member|account)(_?id)?s?$/i;
    for (const tool of tools) {
      const fields = Object.keys(tool.inputSchema.properties ?? {});
      expect(fields.filter((f) => forbidden.test(f) || /(org|tenant|user|company)_?id/i.test(f)), tool.name).toEqual([]);
    }
  });
});
