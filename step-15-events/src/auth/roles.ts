import { createAccessControl } from "better-auth/plugins/access";
import { adminAc, defaultStatements, memberAc } from "better-auth/plugins/organization/access";

/**
 * The two roles a person can have in a company (a Better Auth organization).
 *
 * The organization plugin ships three roles (owner, admin, member). Stockroom
 * only needs two, so we define them ourselves and leave "owner" out:
 *  - admin: runs the company. Can manage members, invitations and settings.
 *  - member: uses the company's data, but cannot manage who is in it.
 *
 * Fewer roles means fewer cases to check (and test) in every tool later.
 */
export const ac = createAccessControl(defaultStatements);

export const roles = {
  admin: ac.newRole(adminAc.statements),
  member: ac.newRole(memberAc.statements),
};

export type CompanyRole = keyof typeof roles;
