import { env, exports } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import { beforeAll, describe, expect, it } from "vitest";
import { getTenant, tenantContextSchema } from "../src/tenant/context";
import { protectMcp } from "../src/auth/protect-mcp";
import { createServer } from "../src/server";
import { mcpRequest, readReply, rpc } from "./helpers/mcp";
import { mintJwt } from "./helpers/mint";
import { type Connection, MCP_URL, ORIGIN, signUpAndConnect } from "./helpers/oauth";

const RESOURCE_METADATA = `${ORIGIN}/.well-known/oauth-protected-resource/mcp`;

/** Sends one request to the real Worker, the way a client would. */
const worker = (request: Request) => exports.default.fetch(request);

/**
 * A second MCP handler that serves the real server plus one test-only tool,
 * `whoami`, which returns getTenant(ctx). It goes through the same protectMcp
 * as the Worker, so it shows exactly what a real tool handler receives.
 */
const probeHandler = createMcpHandler(
  (): McpServer => {
    const server = createServer();
    server.registerTool(
      "whoami",
      { description: "Test only: who is calling.", inputSchema: z.object({}), outputSchema: tenantContextSchema },
      async (_args, ctx) => {
        const tenant = getTenant(ctx);
        return { content: [{ type: "text", text: JSON.stringify(tenant) }], structuredContent: tenant };
      },
    );
    return server;
  },
  { route: "/mcp" },
);
const probe = (request: Request) => protectMcp(request, env, probeHandler);

async function whoami(token: string) {
  const reply = await rpc(token, "tools/call", { name: "whoami", arguments: {} }, "whoami", probe);
  return reply.result?.structuredContent;
}

/** Changes the member row directly, as an admin's action in another request would. */
async function setRole(c: Connection, role: string) {
  await env.DB.prepare('UPDATE "member" SET "role" = ? WHERE "userId" = ? AND "organizationId" = ?')
    .bind(role, c.userId, c.orgId)
    .run();
}

describe("/mcp without a valid token", () => {
  it("answers 401 with the discovery header when the token is missing", async () => {
    const response = await worker(mcpRequest(undefined, "tools/list", {}));
    expect(response.status).toBe(401);
    // RFC 9728: tells the client where to read how to get a token.
    expect(response.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${RESOURCE_METADATA}"`);
    // Browser-based clients can only read the header if it is exposed.
    expect(response.headers.get("access-control-expose-headers")).toContain("WWW-Authenticate");
    const body = (await response.json()) as { jsonrpc: string; error: { message: string } };
    expect(body.jsonrpc).toBe("2.0");
    expect(body.error.message).toBeTruthy();
  });

  it("answers 401 for a token that is not ours", async () => {
    const response = await worker(mcpRequest("not-a-real-token", "tools/list", {}));
    expect(response.status).toBe(401);
    const header = response.headers.get("www-authenticate") ?? "";
    expect(header).toContain(`resource_metadata="${RESOURCE_METADATA}"`);
    expect(header).toContain('error="invalid_token"');
  });

  it("answers 401 for a token signed by us but issued for another server", async () => {
    const { userId, orgId } = await signUpAndConnect();
    const now = Math.floor(Date.now() / 1000);
    const claims = { sub: userId, org_id: orgId, azp: "some-client", iss: `${ORIGIN}/api/auth`, iat: now, exp: now + 600 };

    // Control: signed the same way with our audience, the token is accepted.
    // So in the second case below, the audience is the only reason for the 401.
    const ours = await mintJwt({ ...claims, aud: MCP_URL });
    expect((await worker(mcpRequest(ours, "tools/list", {}))).status).toBe(200);

    // Same keys, same issuer, same claims: only the audience differs.
    const other = await mintJwt({ ...claims, aud: "https://other.example/mcp" });
    const response = await worker(mcpRequest(other, "tools/list", {}));
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain(`resource_metadata="${RESOURCE_METADATA}"`);
  });
});

describe("/mcp with a valid token", () => {
  let connection: Connection;
  beforeAll(async () => {
    connection = await signUpAndConnect();
  });

  it("serves the tools", async () => {
    const reply = await rpc(connection.accessToken, "tools/list", {});
    const names = (reply.result?.tools as { name: string }[]).map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["list_company_members"]));
    // The step 4 notes tools are gone: step 5 replaces them with sales data.
    expect(names).not.toContain("list_notes");
  });

  it("gives tool handlers one tenant context: user, chosen company, current role, tier and a request id", async () => {
    const first = await whoami(connection.accessToken);
    expect(first).toEqual({
      userId: connection.userId,
      orgId: connection.orgId,
      // A first sign-up creates a personal company with the user as admin.
      role: "admin",
      // Every company is shared until the tenant router (prompt 4).
      tier: "shared",
      database: "HYPERDRIVE",
      requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
    // Resolved per request, so each call gets its own request id.
    const second = await whoami(connection.accessToken);
    expect((second as { requestId?: string })?.requestId).not.toBe((first as { requestId?: string })?.requestId);
  });

  it("sees a role change on the very next call, with the same token", async () => {
    await setRole(connection, "member");
    try {
      expect(await whoami(connection.accessToken)).toMatchObject({ role: "member" });
    } finally {
      await setRole(connection, "admin");
    }
  });

  it("refuses with 403 a role the server does not know", async () => {
    await setRole(connection, "owner");
    try {
      const response = await probe(mcpRequest(connection.accessToken, "tools/list", {}));
      expect(response.status).toBe(403);
    } finally {
      await setRole(connection, "admin");
    }
  });

  it("refuses with 403 once the user is removed from the company", async () => {
    const removed = await signUpAndConnect();
    expect(await whoami(removed.accessToken)).toMatchObject({ role: "admin" });

    await env.DB.prepare('DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?')
      .bind(removed.userId, removed.orgId)
      .run();

    // The token is still valid (signature, audience, expiry), so this is not
    // a 401: the user is known, but no longer allowed in this company.
    const response = await worker(mcpRequest(removed.accessToken, "tools/list", {}));
    expect(response.status).toBe(403);
    expect(response.headers.get("www-authenticate")).toBeNull();
    const body = await readReply(response);
    expect(body.error?.message).toContain("no longer a member");
  });
});

it("sends tokens for this server's /mcp", () => {
  // Guards the test helper itself: tokens must be requested for the same
  // resource protectMcp checks, or every test above would pass for the wrong reason.
  expect(MCP_URL).toBe(`${env.BETTER_AUTH_URL}/mcp`);
});
