// Marks one account's email address as verified: the platform operator's
// job, after checking out of band that the person really controls it (for
// example, they replied from that address, or you know them).
//
//   npm run user:verify-email -- sara@example.com              (local D1)
//   npm run user:verify-email:production -- sara@example.com   (deployed D1)
//
// Why this exists: this server sends no email, so it can never prove an
// address by itself, and an invitation can only be accepted by a signed-in
// user whose email matches it AND is verified (TENANCY.md, "Limits written
// down"). Without that rule anyone could sign up as the invited address and
// join the company. When single sign-on arrives, an identity provider that
// has verified the address will vouch for it instead.

import { execFileSync } from "node:child_process";
import { join } from "node:path";

// Strict on purpose: the address goes into a SQL literal for `wrangler d1
// execute`, which takes no parameters, so nothing outside this pattern
// (quotes above all) may reach it.
const EMAIL = /^[a-z0-9._%+-]{1,64}@[a-z0-9.-]{1,190}\.[a-z]{2,24}$/;

const args = process.argv.slice(2);
const where = args.includes("--remote") ? "--remote" : "--local";
const email = (args.find((a) => !a.startsWith("--")) ?? "").trim().toLowerCase();
if (!EMAIL.test(email)) {
  console.error("Usage: npm run user:verify-email -- <email>   (or user:verify-email:production)");
  process.exit(1);
}

const sql = `UPDATE "user" SET "emailVerified" = 1, "updatedAt" = CURRENT_TIMESTAMP WHERE lower("email") = '${email}' RETURNING "id"`;
// Run Wrangler's own script with this Node, with no shell in between, so the
// SQL reaches it as one argument on every operating system.
const wrangler = join(import.meta.dirname, "..", "node_modules", "wrangler", "bin", "wrangler.js");
const out = execFileSync(process.execPath, [wrangler, "d1", "execute", "learn-mcp-step-08-auth", where, "--json", "--command", sql], {
  encoding: "utf8",
});
const rows = (JSON.parse(out) as { results: unknown[] }[])[0]?.results ?? [];
console.log(rows.length === 0 ? `No account with ${email} yet. They must sign up first, then run this again.` : `${email} is now verified.`);
