import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getCaller } from "../auth/caller";
import { companyMemberSchema, listCompanyMembers } from "../auth/members";
import { toolError, withStorage } from "./errors";

/**
 * list_company_members: admin only.
 *
 * The company is the one the caller connected with (from the verified token),
 * and the role is the one D1 holds right now (looked up on every request), so
 * an admin who was just demoted is refused on their very next call.
 *
 * A member gets a tool result with isError: true, not an HTTP 403. The request
 * itself is fine; only this one action is not allowed. As a tool result the
 * model can read the reason and explain it to the user, instead of the whole
 * connection looking broken.
 */
export function registerListCompanyMembers(server: McpServer): void {
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List the people in the signed-in user's company, with each person's name, email, role ('admin' or 'member') and when they joined. Only company admins may use this; for anyone else it returns a 'forbidden' error, so tell the user they need an admin to look this up. Results come in pages: if nextOffset is not null, call again with that offset to get more.",
      inputSchema: z.object({
        limit: z
          .number({ error: "limit must be a whole number from 1 to 100." })
          .int("limit must be a whole number from 1 to 100.")
          .min(1, "limit must be at least 1.")
          .max(100, "limit can be at most 100: use offset to get more members.")
          .default(50)
          .describe("How many members to return in this page, 1 to 100. Defaults to 50."),
        offset: z
          .number({ error: "offset must be a whole number, 0 or more." })
          .int("offset must be a whole number, 0 or more.")
          .min(0, "offset can't be negative.")
          .default(0)
          .describe("The nextOffset from a previous call, to get the next page. Leave out for the first page."),
      }),
      outputSchema: z.object({
        members: z.array(companyMemberSchema).describe("This page of members, oldest first."),
        nextOffset: z
          .number()
          .nullable()
          .describe("Pass this as offset to get the next page, or null if there are no more members."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ limit, offset }, ctx) => {
      const caller = getCaller(ctx);
      if (caller.role !== "admin") {
        return {
          ...toolError(
            "Forbidden (403): list_company_members requires the admin role in your company, and your role is 'member'. " +
              "Ask one of your company's admins to look up the members, or to make you an admin.",
          ),
          structuredContent: { error: "forbidden", requiredRole: "admin" },
        };
      }

      const result = await withStorage("list the company's members", () =>
        listCompanyMembers(caller.orgId, { limit, offset }),
        "company directory",
      );
      if (!result.ok) return result.error;
      const page = result.value;

      const summary =
        page.members.length === 0
          ? "No members on this page. Call again with offset 0 to start from the first page."
          : `${page.members.length} member(s)${page.nextOffset !== null ? "; more are available with the next offset" : ""}:\n` +
            page.members.map((m) => `- ${m.name} <${m.email}> · ${m.role} · joined ${m.joinedAt.slice(0, 10)}`).join("\n");

      return {
        content: [{ type: "text", text: summary }],
        structuredContent: page,
      };
    },
  );
}
