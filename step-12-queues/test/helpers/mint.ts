import { env } from "cloudflare:workers";
import { signJWT } from "better-auth/plugins";
import { authFromEnv } from "../../src/auth/auth";

/**
 * Signs a JWT with the auth server's own keys, as Better Auth does for access
 * tokens, so a test can change one thing (audience, header type) and see the
 * /mcp guard refuse it. `typ` defaults to "at+jwt", an access token's type.
 */
export async function mintJwt(payload: Record<string, unknown>, typ: string | null = "at+jwt"): Promise<string> {
  const context = await authFromEnv(env).$context;
  return signJWT({ context } as Parameters<typeof signJWT>[0], {
    options: undefined,
    payload,
    ...(typ ? { header: { typ } } : {}),
  });
}
