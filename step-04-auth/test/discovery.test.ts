import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// BETTER_AUTH_URL in tests is http://localhost:8787 (see vitest.config.ts).
const ORIGIN = "http://localhost:8787";
const ISSUER = `${ORIGIN}/api/auth`;
const RESOURCE = `${ORIGIN}/mcp`;

async function getJson(path: string): Promise<Record<string, unknown>> {
  const res = await exports.default.fetch(`${ORIGIN}${path}`);
  expect(res.status, path).toBe(200);
  return (await res.json()) as Record<string, unknown>;
}

describe("OAuth discovery", () => {
  it("publishes protected resource metadata for /mcp (RFC 9728)", async () => {
    // Clients try the path-specific URL first, then the root one.
    for (const path of [
      "/.well-known/oauth-protected-resource/mcp",
      "/.well-known/oauth-protected-resource",
    ]) {
      const doc = await getJson(path);
      expect(doc.resource).toBe(RESOURCE);
      expect(doc.authorization_servers).toEqual([ISSUER]);
    }
  });

  it("publishes authorization server metadata with CIMD on (RFC 8414)", async () => {
    for (const path of [
      "/.well-known/oauth-authorization-server/api/auth",
      "/.well-known/oauth-authorization-server",
    ]) {
      const doc = await getJson(path);
      expect(doc.issuer).toBe(ISSUER);
      expect(doc.client_id_metadata_document_supported).toBe(true);
      // Public clients (CIMD, no secret) must be accepted at the token endpoint.
      expect(doc.token_endpoint_auth_methods_supported).toContain("none");
      // PKCE with S256 is required by MCP.
      expect(doc.code_challenge_methods_supported).toEqual(["S256"]);
      // DCR is still on, as the fallback.
      expect(doc.registration_endpoint).toBe(`${ISSUER}/oauth2/register`);
      // Only user-driven grants: no client_credentials.
      expect(doc.grant_types_supported).toEqual(["authorization_code", "refresh_token"]);
    }
  });

  it("serves the OpenID document at the root too", async () => {
    for (const path of ["/.well-known/openid-configuration", "/api/auth/.well-known/openid-configuration"]) {
      const doc = await getJson(path);
      expect(doc.issuer).toBe(ISSUER);
    }
  });

  it("advertises only the scopes a client may be granted", async () => {
    const doc = await getJson("/.well-known/oauth-authorization-server");
    expect(doc.scopes_supported).toEqual(["openid", "offline_access"]);
  });

  // Regression: Claude asks for every scope in scopes_supported. When we
  // advertised "profile" and "email" but registered clients only for "openid"
  // and "offline_access", authorize answered invalid_scope and Claude said the
  // sign-in service "turned down Claude's request to connect".
  it("lets a client that asks for every advertised scope reach sign-in", async () => {
    const doc = await getJson("/.well-known/oauth-authorization-server");
    const register = await exports.default.fetch(`${ISSUER}/oauth2/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      // Claude's real redirect URI and client shape (public, PKCE).
      body: JSON.stringify({
        client_name: "Claude",
        redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      }),
    });
    expect(register.status).toBe(201);
    const { client_id } = (await register.json()) as { client_id: string };

    const query = new URLSearchParams({
      response_type: "code",
      client_id,
      redirect_uri: "https://claude.ai/api/mcp/auth_callback",
      scope: (doc.scopes_supported as string[]).join(" "),
      state: "s",
      code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      code_challenge_method: "S256",
      resource: RESOURCE,
    });
    const res = await exports.default.fetch(`${ISSUER}/oauth2/authorize?${query}`, { redirect: "manual" });
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("location") ?? "", ORIGIN);
    expect(location.searchParams.get("error")).toBeNull();
    expect(location.pathname).toBe("/sign-in");
  });

  it("keeps the session-JWT endpoint switched off", async () => {
    const res = await exports.default.fetch(`${ISSUER}/token`);
    expect(res.status).toBe(404);
  });
});
