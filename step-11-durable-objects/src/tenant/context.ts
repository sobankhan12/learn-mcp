import type { requireMcpAuth } from "@better-auth/mcp";
import type { AuthInfo, ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type Auth, ORG_CLAIM } from "../auth/auth";
import { databaseBindingSchema, isBound, placementOf } from "../db/router";

/**
 * The tenant module: who is calling, for which company, with which rights.
 *
 * It is resolved ONCE per request, in resolveTenant() below, and every tool,
 * resource and prompt handler reads it with getTenant(ctx). Nothing else in
 * the server decides which company a request is for (book lesson 18.10).
 *
 *   - Membership decides WHICH company's data a call may touch: the company
 *     in the token, and only while the user is still a member of it.
 *   - The role decides WHAT the call may do there: tools check
 *     tenant.role, never a role claimed by the model or the token.
 */

/**
 * The verified access-token claims requireMcpAuth hands to its handler. Taken
 * from its own signature, so we need no direct dependency on the JWT library.
 */
export type AccessTokenClaims = Parameters<Parameters<typeof requireMcpAuth>[1]>[1];

/**
 * Better Auth IDs are letters and digits. We also allow "_" and "-", but never
 * ":", because these IDs go into storage keys such as
 * org:<orgId>:user:<userId>:..., and a ":" inside one could make a key that
 * reaches into another company's or user's space.
 */
export const idSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

/** The two roles a person can have in a company (see src/auth/roles.ts). */
export const roleSchema = z.enum(["admin", "member"]);
export type Role = z.infer<typeof roleSchema>;

/**
 * Where a company's business data lives (TENANCY.md):
 *   - shared:    the shared Neon database, kept apart by row-level security
 *   - dedicated: the company's own Neon database (the enterprise tier)
 * Tools never look at this; only the database router does.
 */
export const tierSchema = z.enum(["shared", "dedicated"]);
export type Tier = z.infer<typeof tierSchema>;

/**
 * One schema gives the TypeScript type and the runtime check, so a role we do
 * not know (for example a stray "owner" row) is refused instead of trusted.
 */
export const tenantContextSchema = z.object({
  orgId: idSchema,
  userId: idSchema,
  role: roleSchema,
  tier: tierSchema,
  /**
   * The Hyperdrive binding that holds this company's business data, chosen by
   * the tenant router. Only forTenant() reads it; tools never do.
   */
  database: databaseBindingSchema,
  /** A fresh ID for this request, for log lines and the TenantEnvelope. */
  requestId: z.uuid(),
});

export type TenantContext = z.infer<typeof tenantContextSchema>;

export type ResolveTenantResult = { ok: true; tenant: TenantContext } | { ok: false; response: Response };

/**
 * Turns a verified access token into the request's TenantContext.
 *
 * - userId comes from the token's `sub` and orgId from its `org_id` claim.
 *   requireMcpAuth has already checked the signature, issuer, audience and
 *   expiry, so these values were written by our auth server, not the client.
 *   The user picked the company when they connected, and a token speaks for
 *   that one company for its whole life: there is no way to switch it.
 * - Membership and role are NOT taken from the token. A token lives for a
 *   while after it is issued, so we read the member row from D1 on every
 *   request: if an admin removes someone or demotes them, the very next call
 *   sees it.
 */
export async function resolveTenant(auth: Auth, claims: AccessTokenClaims): Promise<ResolveTenantResult> {
  const userId = claims.sub;
  const orgId = claims[ORG_CLAIM];
  if (typeof userId !== "string" || userId.length === 0 || typeof orgId !== "string" || orgId.length === 0) {
    return { ok: false, response: forbidden("This access token has no user or company. Reconnect the server and choose a company.") };
  }

  const ctx = await auth.$context;
  const member = await ctx.adapter.findOne<{ role: string }>({
    model: "member",
    where: [
      { field: "userId", value: userId },
      { field: "organizationId", value: orgId },
    ],
  });
  if (!member) {
    return {
      ok: false,
      response: forbidden(
        "You are no longer a member of the company this connection was made for. Ask an admin to add you again, or reconnect and choose another company.",
      ),
    };
  }

  // Where the company's data lives (src/db/router.ts). A dedicated company
  // whose database this Worker can't reach is refused, never sent to the
  // shared database instead: there it would see none of its data, and a write
  // would land in the wrong place.
  const placement = await placementOf(orgId);
  if (!isBound(placement.database)) {
    console.error(JSON.stringify({ event: "tenant_database_unbound", orgId, database: placement.database }));
    return {
      ok: false,
      response: Response.json(
        { jsonrpc: "2.0", error: { code: -32000, message: "Your company's database is not reachable right now. Please contact Stockroom support." }, id: null },
        { status: 503 },
      ),
    };
  }

  const parsed = tenantContextSchema.safeParse({
    userId,
    orgId,
    role: member.role,
    tier: placement.tier,
    database: placement.database,
    requestId: crypto.randomUUID(),
  });
  if (!parsed.success) {
    return {
      ok: false,
      response: forbidden(
        "Your account or your role in this company is not one this server recognises. Ask an admin to set your role to admin or member.",
      ),
    };
  }
  return { ok: true, tenant: parsed.data };
}

/**
 * Why 403 and not 401: the token itself is valid. A 401 tells the client
 * "get a new token", so it would refresh or sign in again and receive a token
 * for the same company, and the user would loop. 403 says "you are who you say
 * you are, but you may not do this" (RFC 6750 section 3.1), which is the truth
 * after a removal, and the message tells the person what to do next.
 *
 * The body is a JSON-RPC error, the same shape requireMcpAuth uses for its 401,
 * so MCP clients show the message.
 */
function forbidden(message: string): Response {
  return Response.json({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }, { status: 403 });
}

/** Where the tenant travels inside the MCP SDK's AuthInfo (its `extra` field). */
const TENANT_KEY = "tenant";

/**
 * Packs the tenant into the MCP SDK's standard AuthInfo. The SDK hands this
 * object to every request handler as `ctx.http.authInfo`, so it is the one
 * standard way (SDK v2, any client) for a handler to learn who is calling.
 */
export function toAuthInfo(request: Request, claims: AccessTokenClaims, tenant: TenantContext): AuthInfo {
  // "Bearer <token>" or "DPoP <token>": requireMcpAuth accepted either.
  const token = request.headers.get("authorization")?.split(" ")[1] ?? "";
  const scopes = typeof claims.scope === "string" ? claims.scope.split(" ").filter(Boolean) : [];
  const clientId = typeof claims.azp === "string" ? claims.azp : "";
  const audience = Array.isArray(claims.aud) ? claims.aud[0] : claims.aud;
  return {
    token,
    clientId,
    scopes,
    ...(claims.exp !== undefined && { expiresAt: claims.exp }),
    ...(audience !== undefined && { resource: new URL(audience) }),
    extra: { [TENANT_KEY]: tenant },
  };
}

/**
 * The tenant of the current request, for use inside a tool, resource or
 * prompt handler: `const tenant = getTenant(ctx);`
 *
 * Every /mcp request passes through requireMcpAuth and resolveTenant first, so
 * a missing tenant means the server was wired wrongly. We throw rather than
 * fall back to some default company, because a default would leak data.
 */
export function getTenant(ctx: Pick<ServerContext, "http">): TenantContext {
  const parsed = tenantContextSchema.safeParse(ctx.http?.authInfo?.extra?.[TENANT_KEY]);
  if (!parsed.success) {
    throw new Error("No tenant on this request: /mcp must be served through protectMcp().");
  }
  return parsed.data;
}
