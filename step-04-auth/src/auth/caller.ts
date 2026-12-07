import type { requireMcpAuth } from "@better-auth/mcp";
import type { AuthInfo, ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type Auth, ORG_CLAIM } from "./auth";

/**
 * The verified access-token claims requireMcpAuth hands to its handler. Taken
 * from its own signature, so we need no direct dependency on the JWT library.
 */
export type AccessTokenClaims = Parameters<Parameters<typeof requireMcpAuth>[1]>[1];

/**
 * Who is calling a tool: the signed-in user, the company they chose when they
 * connected, and their role in that company right now.
 *
 * One schema gives the TypeScript type and the runtime check, so a role we do
 * not know (for example a stray "owner" row) is refused instead of trusted.
 */
/**
 * Better Auth IDs are letters and digits. We also allow "_" and "-", but never
 * ":", because these IDs go into storage keys such as
 * org:<orgId>:user:<userId>:note:<noteId>, and a ":" inside one could make a
 * key that reaches into another user's space.
 */
const idSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

export const callerSchema = z.object({
  userId: idSchema,
  orgId: idSchema,
  role: z.enum(["admin", "member"]),
});

export type Caller = z.infer<typeof callerSchema>;

/** Where the caller travels inside the MCP SDK's AuthInfo (its `extra` field). */
const CALLER_KEY = "caller";

export type ResolveCallerResult = { ok: true; caller: Caller } | { ok: false; response: Response };

/**
 * Turns a verified access token into a Caller, once per request.
 *
 * - userId comes from the token's `sub` and orgId from its `org_id` claim.
 *   requireMcpAuth has already checked the signature, issuer, audience and
 *   expiry, so these values were written by our auth server, not the client.
 *   No tool, resource or prompt ever takes a user or company as input.
 * - The role is NOT taken from the token. A token lives for a while after it
 *   is issued, so we read the member row from D1 on every request: if an admin
 *   removes someone or demotes them, the very next call sees it.
 */
export async function resolveCaller(auth: Auth, claims: AccessTokenClaims): Promise<ResolveCallerResult> {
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
    return { ok: false, response: forbidden("You are no longer a member of the company this connection was made for. Ask an admin to add you again, or reconnect and choose another company.") };
  }

  const parsed = callerSchema.safeParse({ userId, orgId, role: member.role });
  if (!parsed.success) {
    return { ok: false, response: forbidden("Your account or your role in this company is not one this server recognises. Ask an admin to set your role to admin or member.") };
  }
  return { ok: true, caller: parsed.data };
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
  return Response.json(
    { jsonrpc: "2.0", error: { code: -32000, message }, id: null },
    { status: 403 },
  );
}

/**
 * Packs the caller into the MCP SDK's standard AuthInfo. The SDK hands this
 * object to every request handler as `ctx.http.authInfo`, so it is the one
 * standard way (SDK v2, any client) for a tool to learn who is calling.
 */
export function toAuthInfo(request: Request, claims: AccessTokenClaims, caller: Caller): AuthInfo {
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
    extra: { [CALLER_KEY]: caller },
  };
}

/**
 * The caller of the current request, for use inside a tool, resource or
 * prompt handler: `const caller = getCaller(ctx);`
 *
 * Every /mcp request passes through requireMcpAuth and resolveCaller first, so
 * a missing caller means the server was wired wrongly. We throw rather than
 * fall back to some default user, because a default would leak data.
 */
export function getCaller(ctx: Pick<ServerContext, "http">): Caller {
  const parsed = callerSchema.safeParse(ctx.http?.authInfo?.extra?.[CALLER_KEY]);
  if (!parsed.success) {
    throw new Error("No authenticated caller on this request: /mcp must be served through protectMcp().");
  }
  return parsed.data;
}
