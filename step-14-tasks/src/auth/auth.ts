import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { APIError } from "better-auth/api";
import { jwt, organization } from "better-auth/plugins";
import { fetchClientMetadataResource } from "./client-metadata-fetch";
import { ac, roles } from "./roles";

/**
 * Hosts whose Client ID Metadata Documents we accept. A CIMD client_id is an
 * HTTPS URL that the client controls, so this list decides which apps may
 * connect without registering first. ChatGPT publishes
 * https://chatgpt.com/oauth/client.json; Claude publishes its documents
 * under https://claude.ai/oauth/.
 */
const ALLOWED_CLIENT_METADATA_HOSTS = new Set(["claude.ai", "chatgpt.com"]);

/** Paths of the HTML pages this Worker serves (see src/auth/pages.ts). */
export const PAGES = {
  signIn: "/sign-in",
  selectCompany: "/select-company",
  consent: "/consent",
  /** Where an invitee accepts an invitation, signed in in their own browser (step 7). */
  acceptInvitation: "/accept-invitation",
} as const;

/** The claim that carries the chosen company in every access token. */
export const ORG_CLAIM = "org_id";

export interface AuthConfig {
  /**
   * Better Auth's database: the D1 binding in the Worker, or a local SQLite
   * database when the CLI generates the schema (see auth.config.ts).
   */
  database: BetterAuthOptions["database"];
  /** Public origin of this Worker, e.g. https://learn-mcp-step-14.<you>.workers.dev */
  baseURL: string;
  /** Signs cookies and encrypts the JWT signing keys. A secret, never committed. */
  secret: string;
}

/**
 * The MCP endpoint's URL, which is also the OAuth "resource" (RFC 8707) every
 * access token is bound to. One helper, used by both the auth server (which
 * puts it in tokens) and the /mcp guard (which checks it), so they never drift.
 */
export function mcpResourceFor(baseURL: string): string {
  return new URL("/mcp", baseURL).toString();
}

interface Membership {
  organizationId: string;
  role: string;
}

/**
 * Builds the Better Auth instance.
 *
 * A factory rather than a module-level `auth`: in the Worker the D1 binding and
 * secrets only exist on `env`, which arrives with each request, and the
 * Better Auth CLI (which runs in Node, not in Workers) must be able to build
 * the same config with a different database. One function keeps both in step,
 * so the schema the CLI generates always matches the plugins the Worker runs.
 */
export function createAuth(config: AuthConfig) {
  // The MCP endpoint is the protected resource. Access tokens are issued for
  // exactly this URL (their audience), so a token for another server is useless here.
  const mcpResource = mcpResourceFor(config.baseURL);

  /** Companies the user belongs to, read fresh from D1. */
  const membershipsOf = async (userId: string): Promise<Membership[]> => {
    const ctx = await auth.$context;
    const rows = await ctx.adapter.findMany<Membership>({
      model: "member",
      where: [{ field: "userId", value: userId }],
    });
    return rows.map((row) => ({ organizationId: row.organizationId, role: row.role }));
  };

  const auth = betterAuth({
    // Where the Worker is reachable. Better Auth builds every URL it hands
    // out (the issuer, redirects, discovery documents) from this.
    baseURL: config.baseURL,
    secret: config.secret,
    // D1 directly: Better Auth recognises a D1 binding and uses its built-in
    // Kysely D1 dialect. D1 has no interactive transactions, so Better Auth
    // runs those writes one by one.
    database: config.database,

    // Email and password is the only sign-in method for now. Social sign-in
    // and single sign-on come later.
    emailAndPassword: { enabled: true },

    // The jwt() plugin adds a GET /token endpoint that turns a browser session
    // into a JWT signed with the same keys as the MCP access tokens. We turn it
    // off: such a session JWT should never be usable as an access token.
    disabledPaths: ["/token"],

    rateLimit: {
      // On explicitly. Better Auth only turns it on by itself when NODE_ENV is
      // "production", which a Worker doesn't reliably set, and without it
      // anyone could guess passwords as fast as they like.
      enabled: true,
      // Counters live in D1, not in memory: a Worker has many short-lived
      // copies, so in-memory counters would reset and never add up.
      storage: "database",
      // Anyone may register a client without signing in (DCR), so cap it per
      // IP: enough for a real client, too few to flood the client table.
      // Sign-in and sign-up already have Better Auth's own limit (3 per 10 s).
      customRules: { "/oauth2/register": { window: 60, max: 5 } },
    },

    advanced: {
      // Where the client's IP comes from, for rate limiting. On Cloudflare,
      // CF-Connecting-IP is set by Cloudflare itself. The default,
      // X-Forwarded-For, can be sent by the client, so an attacker could pick
      // a new "IP" for every attempt and never hit the limit.
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
    },

    databaseHooks: {
      user: {
        create: {
          // Every user belongs to a company. On first sign-up we create a
          // personal company with the user as its admin, so they can use the
          // server straight away and later invite others to it.
          after: async (user) => {
            await auth.api.createOrganization({
              body: {
                name: `${user.name || user.email.split("@")[0]}'s company`,
                slug: `personal-${user.id.toLowerCase()}`,
                userId: user.id,
              },
            });
          },
        },
      },
      session: {
        create: {
          // Start each new session in the user's first company. A brand-new
          // user's first session can start before their personal company is
          // written, so it may still be empty; consentReferenceId below then
          // falls back to their only company.
          before: async (session) => {
            const [first] = await membershipsOf(session.userId);
            return { data: { ...session, activeOrganizationId: first?.organizationId ?? null } };
          },
        },
      },
    },

    plugins: [
      // Signs access tokens as JWTs and publishes the public keys (JWKS), so
      // the MCP endpoint can verify a token without a database lookup.
      // disableSettingJwtHeader stops Better Auth adding a session JWT to
      // every response (the set-auth-jwt header): browser sessions must not
      // turn into tokens that look like MCP access tokens.
      jwt({ disableSettingJwtHeader: true }),

      // Companies (tenants) and roles. Each user is a member of one or more
      // companies with the role "admin" or "member".
      organization({
        ac,
        roles,
        // Whoever creates a company is its admin. We have no "owner" role.
        creatorRole: "admin",
        // The server sends no email, so it never proves an address itself.
        // An invitation is accepted only by a signed-in user whose email
        // matches it AND is verified (TENANCY.md, "Limits written down").
        // Without this, anyone could sign up as the invited address and join.
        requireEmailVerificationOnInvitation: true,
      }),

      // The OAuth 2.1 authorization server for MCP clients. mcp() wraps
      // Better Auth's oauthProvider(), so we never add oauthProvider() too.
      mcp({
        // The protected resource (RFC 8707 / RFC 9728). Published in
        // /.well-known/oauth-protected-resource and bound into every token.
        resource: mcpResource,
        // Our own HTML pages for sign-in and consent (src/auth/pages.ts).
        loginPage: PAGES.signIn,
        consentPage: PAGES.consent,
        // A refresh token works once. mcp() would otherwise accept a reused
        // refresh token for 30 seconds; 0 keeps strict replay detection, so a
        // stolen refresh token is caught the first time both copies are used.
        refreshTokenReuseInterval: 0,
        // Only the grants a person-driven MCP client needs. Client credentials
        // (machine-to-machine, no user) is off: every token here acts for a user.
        grantTypes: ["authorization_code", "refresh_token"],
        // The scopes this server supports, and so advertises in its discovery
        // documents. MCP clients such as Claude ask for every advertised scope,
        // so this must match what a client may be granted (the ceiling below):
        // with Better Auth's default list ("profile" and "email" as well) Claude
        // asked for scopes its client wasn't allowed and got invalid_scope.
        // We need no profile or email claims: tools get the user from the token.
        scopes: ["openid", "offline_access"],
        // A new Better Auth instance is built per request on Workers, so
        // remember per process (not per instance) that the resource row is
        // seeded; otherwise every request would re-read it from D1.
        resourceSeedScope: "process",

        // Pick a company when the user belongs to more than one. After sign-in
        // the user is sent to the select-company page; the company they choose
        // becomes the consent's reference and ends up in the token.
        postLogin: {
          page: PAGES.selectCompany,
          shouldRedirect: async ({ user, session, isContinuation }) => {
            const memberships = await membershipsOf(user.id);
            if (memberships.length <= 1) return false;
            // Returning from the page: continue only if the active company is
            // really one of theirs (the continue request proves nothing alone).
            if (isContinuation) {
              return !memberships.some((m) => m.organizationId === session.activeOrganizationId);
            }
            return true;
          },
          // The consent (and so every token from it) belongs to one company.
          consentReferenceId: async ({ user, session }) => {
            const memberships = await membershipsOf(user.id);
            const active = memberships.find((m) => m.organizationId === session.activeOrganizationId);
            const chosen = active ?? (memberships.length === 1 ? memberships[0] : undefined);
            if (!chosen) {
              throw new APIError("FORBIDDEN", { message: "Choose a company you belong to first." });
            }
            return chosen.organizationId;
          },
        },

        // Put the chosen company in the access token. The MCP server reads it
        // from the verified token, and never from tool input.
        customAccessTokenClaims: ({ referenceId }) => (referenceId ? { [ORG_CLAIM]: referenceId } : {}),

        // Dynamic Client Registration (RFC 7591) stays on only as the fallback
        // the 2026-07-28 spec still allows (it is deprecated there). Clients
        // that support Client ID Metadata Documents use those instead.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        // What a registered client (by DCR or by its metadata document) may ask
        // for: sign-in identity and a refresh token, nothing more. Keep it equal
        // to `scopes` above.
        clientRegistrationDefaultScopes: ["openid", "offline_access"],
      }),

      // Client ID Metadata Documents: a client identifies itself with an HTTPS
      // URL that serves its metadata, so it needs no registration step.
      cimd({
        fetchClientMetadataResource,
        // Apply the rules MCP 2026-07-28 pins (CIMD draft-00): the document
        // must have client_name and redirect_uris.
        metadataProfile: "mcp-2026-07-28",
        // Only fetch documents from the client hosts we expect.
        isMetadataDocumentUrlAllowed: (clientIdUrl) =>
          ALLOWED_CLIENT_METADATA_HOSTS.has(new URL(clientIdUrl).hostname),
      }),
    ],
  });

  return auth;
}

export type Auth = ReturnType<typeof createAuth>;

/**
 * The shortest BETTER_AUTH_SECRET we run with. 32 random bytes in base64 (what
 * the README's command makes) is 44 characters.
 */
const MIN_SECRET_LENGTH = 32;

/** The Worker's auth instance, built from its bindings and secrets. */
export function authFromEnv(env: Env): Auth {
  // Refuse to run without a real secret. If it were missing, Better Auth would
  // fall back to a built-in default that is public in its source code, and
  // anyone could forge session cookies. Better Auth only refuses that default
  // when NODE_ENV is "production", which a Worker doesn't reliably set, so we
  // check it ourselves. The error names the fix but never the value.
  if (!env.BETTER_AUTH_SECRET || env.BETTER_AUTH_SECRET.length < MIN_SECRET_LENGTH) {
    throw new Error(
      `BETTER_AUTH_SECRET is missing or shorter than ${MIN_SECRET_LENGTH} characters. ` +
        "Set it with `npx cf workers secrets update BETTER_AUTH_SECRET` (and in .dev.vars for local dev).",
    );
  }
  return createAuth({
    database: env.DB,
    baseURL: env.BETTER_AUTH_URL,
    secret: env.BETTER_AUTH_SECRET,
  });
}
