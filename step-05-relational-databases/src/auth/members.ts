import { env } from "cloudflare:workers";
import { z } from "zod";
import { authFromEnv } from "./auth";
import { callerSchema } from "./caller";

/** One person in a company, as list_company_members returns them. */
export const companyMemberSchema = z.object({
  userId: z.string().describe("The member's user ID."),
  name: z.string().describe("The member's name."),
  email: z.string().describe("The member's email address."),
  role: callerSchema.shape.role.describe("The member's role in the company: 'admin' or 'member'."),
  joinedAt: z.string().describe("When they joined the company, in ISO 8601 (UTC)."),
});
export type CompanyMember = z.infer<typeof companyMemberSchema>;

interface MemberRow {
  userId: string;
  role: string;
  createdAt: Date | string;
}
interface UserRow {
  id: string;
  name: string;
  email: string;
}

/**
 * One page of a company's members, oldest first, read from D1 (Better Auth's
 * `member` and `user` tables) through Better Auth's own database adapter.
 *
 * `orgId` must come from the verified caller, never from tool input: this
 * function trusts it, so the tool is where the admin check happens.
 */
export async function listCompanyMembers(
  orgId: string,
  page: { limit: number; offset: number },
): Promise<{ members: CompanyMember[]; nextOffset: number | null }> {
  const ctx = await authFromEnv(env).$context;
  const where = [{ field: "organizationId", value: orgId }];

  // Ask for one row more than the page, to know whether another page exists
  // without a separate count query.
  const rows = await ctx.adapter.findMany<MemberRow>({
    model: "member",
    where,
    sortBy: { field: "createdAt", direction: "asc" },
    limit: page.limit + 1,
    offset: page.offset,
  });
  const pageRows = rows.slice(0, page.limit);

  const users =
    pageRows.length === 0
      ? []
      : await ctx.adapter.findMany<UserRow>({
          model: "user",
          where: [{ field: "id", operator: "in", value: pageRows.map((r) => r.userId) }],
        });
  const byId = new Map(users.map((u) => [u.id, u]));

  const members = pageRows.flatMap((row): CompanyMember[] => {
    const user = byId.get(row.userId);
    const role = callerSchema.shape.role.safeParse(row.role);
    // Skip a row we can't describe properly rather than guess at it.
    if (!user || !role.success) return [];
    return [
      {
        userId: row.userId,
        name: user.name,
        email: user.email,
        role: role.data,
        joinedAt: new Date(row.createdAt).toISOString(),
      },
    ];
  });

  return { members, nextOffset: rows.length > page.limit ? page.offset + page.limit : null };
}
