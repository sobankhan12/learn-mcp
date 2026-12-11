// Sets the password of the connector role (stockroom_app) on one branch.
//
//   npm run neon:set-app-password              (dev: reads .env.migrate)
//   npm run neon:set-app-password:production   (reads .env.migrate.production)
//
// Migration 0006 makes the role but can't hold its password, because a
// migration file is committed to git. This script reads APP_DB_PASSWORD and
// DIRECT_DATABASE_URL from a git-ignored env file and runs ALTER ROLE as the
// owner. Run it once on a branch after 0006, and again after you change the
// password (then update the Hyperdrive config too:
// `npx wrangler hyperdrive update <id> --origin-password ...`).
//
// A branch made from this one copies the role and its password, so step-08-dev
// and the tests' throwaway branches need no separate run.

import pg from "pg";

export async function setAppPassword(ownerUrl: string, password: string): Promise<void> {
  const db = new pg.Client({ connectionString: ownerUrl });
  await db.connect();
  try {
    // ALTER ROLE can't take a $1 parameter, so the password is quoted with
    // pg's escapeLiteral, never pasted into the SQL as it is.
    await db.query(`ALTER ROLE stockroom_app WITH PASSWORD ${db.escapeLiteral(password)}`);
  } finally {
    await db.end();
  }
}

if (import.meta.main) {
  const url = process.env.DIRECT_DATABASE_URL;
  const password = process.env.APP_DB_PASSWORD;
  if (!url || url.includes("replace-with") || !password || password.includes("replace-with")) {
    console.error("Set DIRECT_DATABASE_URL and APP_DB_PASSWORD in the env file first (see env.migrate.example).");
    process.exit(1);
  }
  // Neon asks for about 60 bits of randomness; 24 random characters is well over that.
  if (password.length < 24) {
    console.error("APP_DB_PASSWORD is too short. Generate one with: node -e \"console.log(require('crypto').randomBytes(24).toString('base64url'))\"");
    process.exit(1);
  }
  try {
    await setAppPassword(url, password);
    console.log(`Password set for stockroom_app on ${new URL(url).hostname.split(".")[0]}.`);
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
}
