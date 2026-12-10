// Shows who is connected to a branch as the connector role, stockroom_app.
//
//   npm run neon:connections:production   (the step-07 branch)
//
// On the production branch only one thing knows stockroom_app's password and
// that branch's host: the Hyperdrive config (local dev uses step-07-dev). So
// every session listed here is Hyperdrive's pool. Use it to confirm that the
// deployed Worker's requests reach Neon through Hyperdrive: call a tool in
// Claude or ChatGPT, then run this. You should see a few sessions, reused
// across many calls rather than one per call, and no session as the owner
// from the Worker.
//
// Connects as the owner (pg_stat_activity shows other roles' sessions only
// to a role that may see them); prints no secret.

import pg from "pg";

const url = process.env.DIRECT_DATABASE_URL;
if (!url || url.includes("replace-with")) {
  console.error("Set DIRECT_DATABASE_URL in the env file first (see env.migrate.example).");
  process.exit(1);
}

const db = new pg.Client({ connectionString: url });
await db.connect();
try {
  const { rows } = await db.query(
    `SELECT pid, usename AS role, coalesce(nullif(application_name, ''), '-') AS application,
            client_addr::text AS from_address, state,
            date_trunc('second', now() - backend_start)::text AS connected_for,
            date_trunc('second', now() - state_change)::text AS idle_or_busy_for
     FROM pg_stat_activity
     WHERE usename = 'stockroom_app'
     ORDER BY backend_start`,
  );
  console.log(`Branch host ${new URL(url).hostname.split(".")[0]}: ${rows.length} session(s) as stockroom_app.`);
  if (rows.length > 0) console.table(rows);
  else console.log("None right now. Call a tool in Claude or ChatGPT, then run this again within a minute or two.");
} finally {
  await db.end();
}
