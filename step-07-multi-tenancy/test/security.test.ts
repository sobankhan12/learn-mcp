import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { authFromEnv } from "../src/auth/auth";
import { mcpRequest } from "./helpers/mcp";
import { mintJwt } from "./helpers/mint";
import { MCP_URL, ORIGIN, randomIp, signUpAndConnect } from "./helpers/oauth";

const ISSUER = `${ORIGIN}/api/auth`;
const worker = (input: string | Request, init?: RequestInit) =>
  exports.default.fetch(input instanceof Request ? input : `${ORIGIN}${input}`, { redirect: "manual", ...init });

/** Signs up from a given IP and returns the session cookie. */
async function signUp(ip: string): Promise<string> {
  const res = await worker("/api/auth/sign-up/email", {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN, "cf-connecting-ip": ip },
    body: JSON.stringify({ email: `u-${crypto.randomUUID()}@example.com`, password: "correct-horse-battery-staple", name: "U" }),
  });
  expect(res.status).toBe(200);
  return res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
}

async function registerClient(redirectUri: string, ip = randomIp()): Promise<Response> {
  return worker("/api/auth/oauth2/register", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": ip },
    body: JSON.stringify({
      client_name: "test",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
}

describe("token validation", () => {
  it("refuses a JWT signed by us with the right issuer and audience that isn't an access token", async () => {
    const { userId, orgId } = await signUpAndConnect();
    const now = Math.floor(Date.now() / 1000);
    const claims = { sub: userId, org_id: orgId, azp: "c", iss: ISSUER, aud: MCP_URL, iat: now, exp: now + 600 };

    // Control: the same claims as an access token (typ at+jwt) are accepted.
    expect((await worker(mcpRequest(await mintJwt(claims), "tools/list", {}))).status).toBe(200);

    for (const typ of [null, "JWT"]) {
      const response = await worker(mcpRequest(await mintJwt(claims, typ), "tools/list", {}));
      expect(response.status).toBe(401);
      const header = response.headers.get("www-authenticate") ?? "";
      expect(header).toContain('error="invalid_token"');
      expect(header).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
    }
  });

  it("refuses an expired access token", async () => {
    const { userId, orgId } = await signUpAndConnect();
    const past = Math.floor(Date.now() / 1000) - 3600;
    const token = await mintJwt({ sub: userId, org_id: orgId, azp: "c", iss: ISSUER, aud: MCP_URL, iat: past, exp: past + 60 });
    expect((await worker(mcpRequest(token, "tools/list", {}))).status).toBe(401);
  });

  it("refuses an access token without the client (azp) claim", async () => {
    const { userId, orgId } = await signUpAndConnect();
    const now = Math.floor(Date.now() / 1000);
    const token = await mintJwt({ sub: userId, org_id: orgId, iss: ISSUER, aud: MCP_URL, iat: now, exp: now + 600 });
    expect((await worker(mcpRequest(token, "tools/list", {}))).status).toBe(401);
  });
});

describe("secret handling", () => {
  it("refuses to start auth with a missing or short secret", () => {
    for (const secret of ["", "too-short"]) {
      expect(() => authFromEnv({ ...env, BETTER_AUTH_SECRET: secret })).toThrow("BETTER_AUTH_SECRET");
    }
    // The error names the setting, never the value.
    try {
      authFromEnv({ ...env, BETTER_AUTH_SECRET: "too-short" });
    } catch (error) {
      expect(String(error)).not.toContain("too-short");
    }
  });
});

describe("redirect URIs and PKCE", () => {
  async function authorize(clientId: string, redirectUri: string, extra: Record<string, string>) {
    const query = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: "openid",
      state: "s",
      resource: MCP_URL,
      ...extra,
    });
    const res = await worker(`/api/auth/oauth2/authorize?${query}`);
    return new URL(res.headers.get("location") ?? "", ORIGIN);
  }
  const S256 = { code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", code_challenge_method: "S256" };

  it("refuses to register a non-HTTPS redirect URI on a public host", async () => {
    expect((await registerClient("http://client.example/callback")).status).toBe(400);
  });

  it("only sends users to the exact registered redirect URI", async () => {
    const { client_id } = (await (await registerClient("https://client.example/cb")).json()) as { client_id: string };
    for (const wrong of ["https://client.example/cb2", "https://client.example/cb/../evil", "https://evil.example/cb"]) {
      const location = await authorize(client_id, wrong, S256);
      // Never redirected to the unregistered URI: the error stays on our origin.
      expect(location.origin).toBe(ORIGIN);
    }
    expect((await authorize(client_id, "https://client.example/cb", S256)).pathname).toBe("/sign-in");
  });

  it("requires PKCE with S256", async () => {
    const { client_id } = (await (await registerClient("https://client.example/cb")).json()) as { client_id: string };
    const cases: Record<string, string>[] = [{}, { code_challenge: "a".repeat(43), code_challenge_method: "plain" }];
    for (const extra of cases) {
      const location = await authorize(client_id, "https://client.example/cb", extra);
      expect(location.pathname).not.toBe("/sign-in");
      expect(location.searchParams.get("error")).toBeTruthy();
    }
  });
});

describe("rate limits", () => {
  it("limits password guessing from one IP", async () => {
    const ip = randomIp();
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) {
      const res = await worker("/api/auth/sign-in/email", {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN, "cf-connecting-ip": ip },
        body: JSON.stringify({ email: "nobody@example.com", password: "wrong-password-123" }),
      });
      statuses.push(res.status);
    }
    expect(statuses.slice(0, 3)).not.toContain(429);
    expect(statuses[3]).toBe(429);
  });

  it("limits client registrations from one IP", async () => {
    const ip = randomIp();
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) statuses.push((await registerClient("https://client.example/cb", ip)).status);
    expect(statuses.slice(0, 5)).toEqual([201, 201, 201, 201, 201]);
    expect(statuses[5]).toBe(429);
  });

  it("counts by CF-Connecting-IP, not the client-controlled X-Forwarded-For", async () => {
    const ip = randomIp();
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) {
      const res = await worker("/api/auth/sign-in/email", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: ORIGIN,
          "cf-connecting-ip": ip,
          // A new made-up address every time: must not reset the count.
          "x-forwarded-for": randomIp(),
        },
        body: JSON.stringify({ email: "nobody@example.com", password: "wrong-password-123" }),
      });
      statuses.push(res.status);
    }
    expect(statuses[3]).toBe(429);
  });
});

describe("cookies, CSRF and CORS", () => {
  it("sets the session cookie HttpOnly and SameSite=Lax", async () => {
    const res = await worker("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, "cf-connecting-ip": randomIp() },
      body: JSON.stringify({ email: `u-${crypto.randomUUID()}@example.com`, password: "correct-horse-battery-staple", name: "U" }),
    });
    const cookie = res.headers.getSetCookie().find((c) => c.includes("session_token")) ?? "";
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
  });

  it("refuses a cookie-authenticated call from another site", async () => {
    const cookie = await signUp(randomIp());
    const res = await worker("/api/auth/organization/set-active", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, origin: "https://evil.example", "cf-connecting-ip": randomIp() },
      body: JSON.stringify({ organizationId: null }),
    });
    expect(res.status).toBe(403);
  });

  it("never lets another site read auth responses with the user's cookies", async () => {
    const cookie = await signUp(randomIp());
    const res = await worker("/api/auth/get-session", { headers: { cookie, origin: "https://evil.example" } });
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    expect(res.headers.get("access-control-allow-credentials")).toBeNull();
  });

  it("allows any origin on /mcp but never with credentials", async () => {
    const res = await worker("/mcp", {
      method: "OPTIONS",
      headers: { origin: "http://localhost:6274", "access-control-request-method": "POST" },
    });
    expect(res.headers.get("access-control-allow-credentials")).toBeNull();
    expect(res.headers.get("access-control-allow-headers")).toContain("Authorization");
  });
});

describe("sign-in pages", () => {
  for (const path of ["/sign-in", "/select-company", "/consent"]) {
    it(`${path} can't be framed and runs only its own nonce-tagged script`, async () => {
      const res = await worker(path);
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("cache-control")).toBe("no-store");
      const csp = res.headers.get("content-security-policy") ?? "";
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toContain("default-src 'none'");
      const nonce = /script-src 'nonce-([^']+)'/.exec(csp)?.[1];
      expect(nonce).toBeTruthy();
      const html = await res.text();
      expect(html).toContain(`<script nonce="${nonce}">`);
      expect(html).not.toMatch(/<script(?! nonce)/);
    });
  }

  it("gives every response a new nonce", async () => {
    const a = (await worker("/sign-in")).headers.get("content-security-policy");
    const b = (await worker("/sign-in")).headers.get("content-security-policy");
    expect(a).not.toBe(b);
  });
});
