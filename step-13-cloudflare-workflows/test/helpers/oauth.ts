import { env, exports } from "cloudflare:workers";
import { authFromEnv } from "../../src/auth/auth";

/**
 * Gets a real MCP access token the way Claude or ChatGPT does, through the
 * Worker's own OAuth endpoints: sign up, register a client, authorize with
 * PKCE, accept the consent, and swap the code for a token. Nothing is minted
 * by hand, so these tests also prove the whole sign-in flow works and that the
 * chosen company ends up in the token.
 */

/** BETTER_AUTH_URL in tests (see vitest.config.ts). */
export const ORIGIN = "http://localhost:8787";
export const MCP_URL = `${ORIGIN}/mcp`;

/** A made-up client callback. The flow never visits it; we read the code from it. */
const REDIRECT_URI = "https://client.example/callback";

export interface Connection {
  accessToken: string;
  userId: string;
  orgId: string;
  /** The user's sign-in email and the connection's refresh token and client. */
  email: string;
  refreshToken: string;
  clientId: string;
}

function fetchWorker(path: string, init?: RequestInit): Promise<Response> {
  return exports.default.fetch(`${ORIGIN}${path}`, { redirect: "manual", ...init });
}

async function expectOk(response: Response, step: string): Promise<Response> {
  if (response.status >= 400) {
    throw new Error(`${step} failed: HTTP ${response.status} ${await response.text()}`);
  }
  return response;
}

/** A random private address, used as a test client's IP. */
export function randomIp(): string {
  const [a, b, c] = crypto.getRandomValues(new Uint8Array(3));
  return `10.${a}.${b}.${c}`;
}

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export interface ConnectOptions {
  /**
   * Also make the new user a member of this existing company, with this role,
   * and connect with it. Inserted directly in D1, as accepting an invitation
   * would. With two companies the user goes through the select-company page.
   */
  join?: { orgId: string; role: "admin" | "member" };
  /** Sign up with this email instead of a random one. */
  email?: string;
}

/**
 * Signs up a brand-new user (who gets a personal company, as admin) and
 * connects, with their personal company or with `join.orgId`.
 */
export async function signUpAndConnect(options: ConnectOptions = {}): Promise<Connection> {
  // Each test user comes from their own IP, as real users do. Rate limiting
  // counts per IP (CF-Connecting-IP), so tests that sign up many users don't
  // share one bucket and trip the sign-up limit.
  const ip = randomIp();
  const call = (path: string, init: RequestInit = {}) =>
    fetchWorker(path, { ...init, headers: { ...(init.headers as Record<string, string> | undefined), "cf-connecting-ip": ip } });

  // 1. Sign up. The response sets the browser session cookie.
  const email = options.email ?? `user-${crypto.randomUUID()}@example.com`;
  const signUp = await expectOk(
    await call("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ email, password: "correct-horse-battery-staple", name: "Test User" }),
    }),
    "sign-up",
  );
  const cookie = signUp.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  const { user } = (await signUp.json()) as { user: { id: string } };

  if (options.join) {
    const ctx = await authFromEnv(env).$context;
    await ctx.adapter.create({
      model: "member",
      data: { organizationId: options.join.orgId, userId: user.id, role: options.join.role, createdAt: new Date() },
    });
    // Choose that company, as the select-company page does.
    await expectOk(
      await call("/api/auth/organization/set-active", {
        method: "POST",
        headers: { "content-type": "application/json", cookie, origin: ORIGIN },
        body: JSON.stringify({ organizationId: options.join.orgId }),
      }),
      "set active company",
    );
  }

  // 2. Register a public client (no secret), as a client without CIMD would.
  const register = await expectOk(
    await call("/api/auth/oauth2/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "vitest",
        redirect_uris: [REDIRECT_URI],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      }),
    }),
    "client registration",
  );
  const { client_id: clientId } = (await register.json()) as { client_id: string };

  // 3. Authorize with PKCE, for this server's /mcp resource. Signed in, the
  //    user is sent to the consent page with a signed query.
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))),
  );
  const authorize = await call(
    `/api/auth/oauth2/authorize?${new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      scope: "openid offline_access",
      state: "test-state",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: MCP_URL,
    })}`,
    { headers: { cookie } },
  );
  let consentUrl = new URL(authorize.headers.get("location") ?? "", ORIGIN);

  // Two companies: the select-company page comes first. The company is
  // already active, so continue the flow as the page's button does.
  if (consentUrl.pathname === "/select-company") {
    const continued = await expectOk(
      await call("/api/auth/oauth2/continue", {
        method: "POST",
        headers: { "content-type": "application/json", cookie, origin: ORIGIN },
        body: JSON.stringify({ postLogin: true, oauth_query: consentUrl.search.slice(1) }),
      }),
      "continue after select-company",
    );
    consentUrl = new URL(((await continued.json()) as { url: string }).url, ORIGIN);
  }
  if (consentUrl.pathname !== "/consent") {
    throw new Error(`authorize did not lead to the consent page: ${authorize.status} ${consentUrl}`);
  }

  // 4. Accept, as the consent page's button does, sending back the signed query.
  const consent = await expectOk(
    await call("/api/auth/oauth2/consent", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, origin: ORIGIN },
      body: JSON.stringify({ accept: true, oauth_query: consentUrl.search.slice(1) }),
    }),
    "consent",
  );
  const { url } = (await consent.json()) as { url: string };
  const code = new URL(url).searchParams.get("code");
  if (!code) throw new Error(`consent returned no code: ${url}`);

  // 5. Swap the code for an access token bound to /mcp.
  const token = await expectOk(
    await call("/api/auth/oauth2/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT_URI,
        client_id: clientId,
        code_verifier: verifier,
        resource: MCP_URL,
      }),
    }),
    "token exchange",
  );
  const { access_token: accessToken, refresh_token: refreshToken } = (await token.json()) as { access_token: string; refresh_token: string };

  // The company the token was issued for (its org_id claim). Reading the
  // payload without verifying is fine here: this is the test's own token.
  const payload = JSON.parse(atob(accessToken.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))) as {
    org_id: string;
  };
  return { accessToken, userId: user.id, orgId: payload.org_id, email, refreshToken, clientId };
}

/** Asks for a fresh access token with a refresh token, as a client does when its token runs out. */
export async function refresh(c: Connection): Promise<Response> {
  return fetchWorker("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": randomIp() },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: c.refreshToken, client_id: c.clientId, resource: MCP_URL }),
  });
}

/** Signs up a user with a browser session only (no app connection), and returns the session cookie. */
export async function signUpBrowser(email: string): Promise<{ userId: string; cookie: string }> {
  const response = await expectOk(
    await fetchWorker("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, "cf-connecting-ip": randomIp() },
      body: JSON.stringify({ email, password: "correct-horse-battery-staple", name: "Invited User" }),
    }),
    "sign-up",
  );
  const cookie = response.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  const { user } = (await response.json()) as { user: { id: string } };
  return { userId: user.id, cookie };
}

/** Calls a Better Auth endpoint with a browser session, as the server's own pages do. */
export function browserCall(cookie: string, path: string, body?: unknown): Promise<Response> {
  return fetchWorker(`/api/auth${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { cookie, origin: ORIGIN, "cf-connecting-ip": randomIp(), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
