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
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Strict on purpose: reject anything that isn't a plain address before it
// reaches the database. The query also passes it as a parameter, never inside the SQL.
const EMAIL = /^[a-z0-9._%+-]{1,64}@[a-z0-9.-]{1,190}\.[a-z]{2,24}$/;

const args = process.argv.slice(2);
const remote = args.includes("--remote");
const email = (args.find((a) => !a.startsWith("--")) ?? "").trim().toLowerCase();
if (!EMAIL.test(email)) {
  console.error("Usage: npm run user:verify-email -- <email>   (or user:verify-email:production)");
  process.exit(1);
}

const sql = `UPDATE "user" SET "emailVerified" = 1, "updatedAt" = CURRENT_TIMESTAMP WHERE lower("email") = ? RETURNING "id"`;
// Run cf's own script with this Node, with no shell in between, so the SQL
// reaches it as one argument on every operating system. cf d1 commands reach
// the deployed database unless they say --local.
const cf = join(import.meta.dirname, "..", "node_modules", "cf", "bin", "cf");
// cf takes the database's ID, not its name.
const databaseId = /bindings\.d1\(\{[^}]*\bid: "([0-9a-f-]{36})"/.exec(readFileSync(join(import.meta.dirname, "..", "cloudflare.config.ts"), "utf8"))?.[1];
if (!databaseId) throw new Error("No D1 database ID found in cloudflare.config.ts.");
const body = JSON.stringify({ sql, params: [email] });
const out = execFileSync(process.execPath, [cf, "d1", "raw", databaseId, ...(remote ? [] : ["--local"]), "--body", body], {
  encoding: "utf8",
});
// One result per statement, its rows as arrays.
const rows = (JSON.parse(out) as { results: { rows: unknown[][] } }[])[0]?.results.rows ?? [];
console.log(rows.length === 0 ? `No account with ${email} yet. They must sign up first, then run this again.` : `${email} is now verified.`);
