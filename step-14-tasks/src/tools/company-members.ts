import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { inviteMember, listMyCompanies, removeMember } from "../auth/membership-admin";
import { getTenant } from "../tenant/context";
import { adminOnly, toolError, withStorage } from "./errors";
import { withWriteLimit } from "./write-limit";

/**
 * An email address as a tool argument: trimmed and lower-cased, because
 * invitations and accounts are matched on the exact address.
 */
const emailInput = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(z.email("That isn't an email address, e.g. sara@example.com.").max(254, "That email address is too long."));

/**
 * list_my_companies, invite_member and remove_member.
 *
 * None of them takes a company: each acts on the company this connection was
 * made for (from the verified token), and none can change it. Working in
 * another company means reconnecting and choosing it.
 */
export function registerCompanyMembers(server: McpServer): void {
  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "The companies the signed-in user belongs to, with their role in each, and which one this connection is for. " +
        "This connection only ever works in that one company. To work in another, the user must disconnect and reconnect Stockroom in their app and choose that company; no tool can switch it.",
      inputSchema: z.strictObject({}),
      outputSchema: z.object({
        companies: z.array(
          z.object({
            name: z.string().describe("The company's name."),
            role: z.string().describe("The user's role there: 'admin' or 'member'."),
            current: z.boolean().describe("True for the company this connection works in."),
          }),
        ),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (_args, ctx) => {
      const result = await withStorage("list your companies", () => listMyCompanies(getTenant(ctx)), "company directory");
      if (!result.ok) return result.error;
      const companies = result.value;
      const current = companies.find((c) => c.current);
      const others = companies.filter((c) => !c.current);
      const text =
        `This connection works in ${current ? `${current.name} (you are ${current.role})` : "your chosen company"}.` +
        (others.length === 0
          ? " You belong to no other company."
          : ` You also belong to: ${others.map((c) => `${c.name} (${c.role})`).join(", ")}. ` +
            "To work in one of those, disconnect and reconnect Stockroom in your app and choose it when asked. No tool can switch the company of this connection.");
      return { content: [{ type: "text", text }], structuredContent: { companies } };
    },
  );

  server.registerTool(
    "invite_member",
    {
      title: "Invite a member",
      description:
        "Invite someone by email to the signed-in user's company, as 'member' (default) or 'admin'. Admins only; a member gets a 'forbidden' error. " +
        "The server sends NO email: give the user the returned accept_url to send to the person themselves. " +
        "The person must sign in with exactly that email address, and the address must be verified, before they can accept. The invitation expires after 48 hours.",
      inputSchema: z.strictObject({
        email: emailInput.describe("The invited person's email address."),
        role: z.enum(["member", "admin"], { error: "role must be 'member' or 'admin'." }).default("member").describe("Their role in the company. Default member."),
      }),
      outputSchema: z.object({
        email: z.string(),
        role: z.enum(["member", "admin"]),
        expires_at: z.string().describe("When the invitation stops working, ISO 8601 (UTC)."),
        accept_url: z.string().describe("The link the invited person opens to accept. Share it with them yourself."),
        reused: z.boolean().describe("True if an open invitation for this email already existed and was renewed."),
      }),
      // Re-inviting the same address renews the one open invitation instead
      // of making another, so retries are safe.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    withWriteLimit(async ({ email, role }, ctx) => {
      const tenant = getTenant(ctx);
      const forbidden = adminOnly(tenant.role, "invite_member", "Ask one of your company's admins to send the invitation.");
      if (forbidden) return forbidden;

      const result = await withStorage("create the invitation", () => inviteMember(tenant, email, role), "company directory");
      if (!result.ok) return result.error;
      const invite = result.value;
      if (!invite.ok) return toolError(`${email} is already a member of your company, so there is nothing to invite. Use list_company_members to see their role.`);

      const structured = { email: invite.email, role: invite.role, expires_at: invite.expiresAt, accept_url: invite.acceptUrl, reused: invite.reused };
      return {
        content: [
          {
            type: "text",
            text:
              `${invite.reused ? "Renewed the open invitation" : "Invited"} ${invite.email} as ${invite.role}, valid until ${invite.expiresAt.slice(0, 16).replace("T", " ")} UTC. ` +
              `This server sends no email: send them this link yourself: ${invite.acceptUrl} . ` +
              "They must sign in with exactly this address, and it must be verified, before they can join.",
          },
        ],
        structuredContent: structured,
      };
    }),
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove a member",
      description:
        "Remove a person from the signed-in user's company, by their email. Admins only; a member gets a 'forbidden' error. " +
        "They lose access on their very next call, and their app's tokens for this company are revoked; their account and other companies are not touched. " +
        "You can't remove yourself; another admin must do that. Confirm with the user before calling: this can't be undone except by inviting them again.",
      inputSchema: z.strictObject({
        email: emailInput.describe("The email address of the member to remove."),
      }),
      outputSchema: z.object({
        email: z.string(),
        name: z.string(),
        revoked_tokens: z.number().describe("How many of their tokens for this company were revoked."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    withWriteLimit(async ({ email }, ctx) => {
      const tenant = getTenant(ctx);
      const forbidden = adminOnly(tenant.role, "remove_member", "Ask one of your company's admins to remove the person.");
      if (forbidden) return forbidden;

      const result = await withStorage("remove the member", () => removeMember(tenant, email), "company directory");
      if (!result.ok) return result.error;
      const removed = result.value;
      if (!removed.ok) {
        const why = {
          // The same answer whether the address has no account at all or is
          // only in other companies: nothing about other companies leaks.
          not_member: `${email} is not a member of your company. Use list_company_members to see who is.`,
          self: "You can't remove yourself. Ask another admin of your company to do it.",
        }[removed.reason];
        return toolError(why);
      }
      return {
        content: [
          {
            type: "text",
            text: `Removed ${removed.name} <${removed.email}> from your company. They lose access on their next call; ${removed.revokedTokens} token(s) for this company were revoked.`,
          },
        ],
        structuredContent: { email: removed.email, name: removed.name, revoked_tokens: removed.revokedTokens },
      };
    }),
  );
}
