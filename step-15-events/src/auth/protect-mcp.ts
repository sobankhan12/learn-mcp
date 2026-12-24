import { requireMcpAuth } from "@better-auth/mcp";
import { authFromEnv, mcpResourceFor } from "./auth";
import { eventHeaderProblem } from "../events/protocol";
import { resolveTenant, toAuthInfo } from "../tenant/context";

/** The part of the MCP handler we call: its fetch(), which accepts an AuthInfo. */
interface McpFetchHandler {
  fetch(request: Request, options?: { authInfo?: ReturnType<typeof toAuthInfo> }): Promise<Response>;
}

/**
 * Serves /mcp only to callers with a valid access token, in three steps:
 *
 * 1. requireMcpAuth checks the bearer token: signature (against our own JWKS,
 *    read in-process), issuer, audience (it must be for THIS server's /mcp,
 *    the same resource mcp() binds into tokens) and expiry. With no token or a
 *    bad one it answers 401 with
 *    `WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource/mcp"`,
 *    which is how Claude and ChatGPT discover where to sign in (RFC 9728).
 *    DPoP proofs, if a client sends them, are checked against a replay store
 *    in D1 (its default), never in memory.
 * 2. resolveTenant reads the user and company from the verified token and the
 *    current membership and role from D1, or answers 403.
 * 3. The tenant context rides into the MCP handler as the SDK's standard AuthInfo, and
 *    handlers read it with getTenant(ctx).
 */
export function protectMcp(request: Request, env: Env, mcp: McpFetchHandler): Promise<Response> {
  const resource = mcpResourceFor(env.BETTER_AUTH_URL);

  // Only real access tokens. Our auth server signs other JWTs with the same
  // keys (ID tokens, and session JWTs if /token were ever switched back on).
  // requireMcpAuth checks issuer and audience but not the token type, so a
  // signed JWT of another kind with the right claims would pass. RFC 9068
  // access tokens carry `typ: at+jwt` in their header; refuse anything else.
  const token = bearerToken(request);
  if (token !== undefined && !isAccessTokenJwt(token)) {
    return Promise.resolve(invalidTokenResponse(resource, "The token is not an access token (typ must be at+jwt)."));
  }

  const auth = authFromEnv(env);
  const protectedHandler = requireMcpAuth(
    auth,
    async (req, claims) => {
      const result = await resolveTenant(auth, claims);
      if (!result.ok) return result.response;
      // Step 15: the SDK checks the Mcp-Name header only for the methods it knows.
      const badHeader = await eventHeaderProblem(req);
      if (badHeader) return badHeader;
      return mcp.fetch(req, { authInfo: toAuthInfo(req, claims, result.tenant) });
    },
    // Must equal mcp({ resource }) in auth.ts, or every token is refused for
    // the wrong audience. Both come from the same helper.
    { resource },
  );
  return protectedHandler(request);
}

/** The token from `Authorization: Bearer <t>` or `DPoP <t>`, if there is one. */
function bearerToken(request: Request): string | undefined {
  const match = /^(?:Bearer|DPoP)\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "");
  return match?.[1];
}

/**
 * True for a JWT whose header says it is an access token. Only the header is
 * read here (no trust is placed in it yet); requireMcpAuth then verifies the
 * signature, which also covers the header. Anything that isn't a JWT at all
 * passes through, so requireMcpAuth gives it its usual invalid_token answer.
 */
function isAccessTokenJwt(token: string): boolean {
  const parts = token.split(".");
  if (parts.length !== 3) return true;
  try {
    const header = JSON.parse(atob(parts[0]!.replace(/-/g, "+").replace(/_/g, "/"))) as { typ?: unknown };
    const typ = typeof header.typ === "string" ? header.typ.toLowerCase() : "";
    return typ === "at+jwt" || typ === "application/at+jwt";
  } catch {
    return true;
  }
}

/** The same 401 requireMcpAuth sends, with RFC 6750's invalid_token error. */
function invalidTokenResponse(resource: string, description: string): Response {
  const metadataUrl = new URL("/.well-known/oauth-protected-resource" + new URL(resource).pathname, resource);
  return Response.json(
    { jsonrpc: "2.0", error: { code: -32000, message: description }, id: null },
    {
      status: 401,
      headers: {
        "WWW-Authenticate": `Bearer resource_metadata="${metadataUrl}", error="invalid_token", error_description="${description}"`,
        "Access-Control-Expose-Headers": "WWW-Authenticate",
      },
    },
  );
}
