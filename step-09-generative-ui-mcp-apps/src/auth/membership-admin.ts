import { env } from "cloudflare:workers";
import type { TenantContext } from "../tenant/context";
import { authFromEnv, PAGES } from "./auth";

/**
 * Companies and members, written through Better Auth's database adapter.
 *
 * The organization plugin's own endpoints (/api/auth/organization/*) expect a
 * signed-in BROWSER session, not the connector's OAuth access token, so the
 * MCP tools can't call them. Instead these functions write the same rows
 * through Better Auth's adapter, with the company and user taken only from
 * the tenant context (never from tool input). The admin check happens in the
 * tool, against the live role, before any of these run.
 *
 * Accepting an invitation is the one step that does use the plugin's
 * endpoint: the invitee accepts on this server's /accept-invitation page,
 * signed in in their own browser (src/auth/pages.ts).
 */

/** How long an invitation stays open: the plugin's own default, 48 hours. */
const INVITATION_HOURS = 48;

interface MemberRow {
  id: string;
  userId: string;
  organizationId: string;
  role: string;
}
interface UserRow {
  id: string;
  email: string;
  name: string;
}
interface InvitationRow {
  id: string;
  organizationId: string;
  email: string;
  role: string | null;
  status: string;
  expiresAt: Date | string;
}

const adapter = async () => (await authFromEnv(env).$context).adapter;

/** The caller's own companies: names and roles only, and which one this connection is for. */
export async function listMyCompanies(tenant: TenantContext): Promise<{ name: string; role: string; current: boolean }[]> {
  const db = await adapter();
  const memberships = await db.findMany<MemberRow>({ model: "member", where: [{ field: "userId", value: tenant.userId }] });
  if (memberships.length === 0) return [];
  const orgs = await db.findMany<{ id: string; name: string }>({
    model: "organization",
    where: [{ field: "id", operator: "in", value: memberships.map((m) => m.organizationId) }],
  });
  const names = new Map(orgs.map((o) => [o.id, o.name]));
  return memberships
    .map((m) => ({ name: names.get(m.organizationId) ?? "(unnamed company)", role: m.role, current: m.organizationId === tenant.orgId }))
    .sort((a, b) => Number(b.current) - Number(a.current) || a.name.localeCompare(b.name));
}

/** The member of the caller's company with this email, if any. */
async function memberByEmail(orgId: string, email: string): Promise<{ member: MemberRow; user: UserRow } | null> {
  const db = await adapter();
  const user = await db.findOne<UserRow>({ model: "user", where: [{ field: "email", value: email }] });
  if (!user) return null;
  const member = await db.findOne<MemberRow>({
    model: "member",
    where: [
      { field: "userId", value: user.id },
      { field: "organizationId", value: orgId },
    ],
  });
  return member ? { member, user } : null;
}

export type InviteResult =
  | { ok: true; email: string; role: "admin" | "member"; expiresAt: string; acceptUrl: string; reused: boolean }
  | { ok: false; reason: "already_member" };

/**
 * Invites an email address to the caller's company. If that address already
 * has an open invitation here, it is returned again (with a fresh expiry and
 * the new role) instead of making a second one, so the tool is safe to retry.
 */
export async function inviteMember(tenant: TenantContext, email: string, role: "admin" | "member"): Promise<InviteResult> {
  const db = await adapter();
  // Only membership in THIS company is checked, so the answer never reveals
  // whether the address has an account, or which other companies it is in.
  if (await memberByEmail(tenant.orgId, email)) return { ok: false, reason: "already_member" };

  const expiresAt = new Date(Date.now() + INVITATION_HOURS * 3600 * 1000);
  const open = (
    await db.findMany<InvitationRow>({
      model: "invitation",
      where: [
        { field: "organizationId", value: tenant.orgId },
        { field: "email", value: email },
        { field: "status", value: "pending" },
      ],
    })
  )[0];

  let id: string;
  if (open) {
    await db.update({ model: "invitation", where: [{ field: "id", value: open.id }], update: { role, expiresAt } });
    id = open.id;
  } else {
    const created = await db.create<Record<string, unknown>, InvitationRow>({
      model: "invitation",
      data: { organizationId: tenant.orgId, email, role, status: "pending", expiresAt, createdAt: new Date(), inviterId: tenant.userId },
    });
    id = created.id;
  }

  const acceptUrl = new URL(PAGES.acceptInvitation, env.BETTER_AUTH_URL);
  acceptUrl.searchParams.set("id", id);
  return { ok: true, email, role, expiresAt: expiresAt.toISOString(), acceptUrl: acceptUrl.toString(), reused: Boolean(open) };
}

export type RemoveResult =
  | { ok: true; email: string; name: string; revokedTokens: number }
  | { ok: false; reason: "not_member" | "self" };

/**
 * Removes a person from the caller's company, and everything that would let
 * them back in without asking:
 *
 * - the member row, so their very next /mcp call is refused (the tenant
 *   module re-reads membership on every request), even with a token that
 *   hasn't expired;
 * - their refresh tokens, access-token records and consent for THIS company,
 *   so the app can't quietly get a new token for it either (book lesson
 *   18.14: a refused refresh leaves the refresh token in place otherwise).
 *
 * Their account, and their memberships in other companies, are untouched.
 */
export async function removeMember(tenant: TenantContext, email: string): Promise<RemoveResult> {
  const db = await adapter();
  const found = await memberByEmail(tenant.orgId, email);
  if (!found) return { ok: false, reason: "not_member" };
  // An admin removing themselves could leave nobody to manage the company,
  // and is easy to do by mistake: another admin must do it. (Only admins get
  // here, so the company always keeps at least the admin who asked.)
  if (found.user.id === tenant.userId) return { ok: false, reason: "self" };
  await db.delete({ model: "member", where: [{ field: "id", value: found.member.id }] });

  // Tokens and consent carry the company as their referenceId.
  const scope = [
    { field: "userId", value: found.user.id },
    { field: "referenceId", value: tenant.orgId },
  ];
  let revokedTokens = 0;
  for (const model of ["oauthRefreshToken", "oauthAccessToken"]) {
    revokedTokens += await db.deleteMany({ model, where: scope });
  }
  await db.deleteMany({ model: "oauthConsent", where: scope });

  return { ok: true, email: found.user.email, name: found.user.name, revokedTokens };
}
