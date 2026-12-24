// Shows a company's newest events and whether the queue has published them:
// the platform operator's check that an event was saved and sent out, never a
// tool's (a user asks list_recent_events).
//
//   npm run events:show -- <company-id>              (dev databases)
//   npm run events:show:production -- <company-id>   (the deployed server's)
//
// "published" means the queue handed the event to the company's webhook
// subscriptions, if it has any. Whether a webhook accepted it is in the
// Worker's log: event_delivered or event_delivery_failed.
//
// Connects as each database's owner and only reads. It prints no connection string.

import pg from "pg";
import { dedicatedDatabases } from "./migrate-all.ts";

const orgId = process.argv[2] ?? "";
if (!/^[A-Za-z0-9_-]{1,128}$/.test(orgId)) {
  console.error("Usage: npm run events:show -- <company-id>");
  process.exit(1);
}
const shared = process.env.DIRECT_DATABASE_URL;
if (!shared) throw new Error("DIRECT_DATABASE_URL is not set: see env.migrate.example.");

for (const { name, url } of [{ name: "shared", url: shared }, ...dedicatedDatabases(process.env).map((d) => ({ name: d.binding, url: d.url }))]) {
  const db = new pg.Client({ connectionString: url });
  await db.connect();
  try {
    const { rows } = await db.query<{ seq: string; name: string; occurred_at: Date; published_at: Date | null; data: object }>(
      "SELECT seq, name, occurred_at, published_at, data FROM events WHERE org_id = $1 ORDER BY events.seq DESC LIMIT 20",
      [orgId],
    );
    console.log(`== ${name}: ${rows.length === 0 ? "no events" : `newest ${rows.length}`}`);
    for (const r of rows) {
      const sent = r.published_at ? `published after ${((r.published_at.getTime() - r.occurred_at.getTime()) / 1000).toFixed(1)} s` : "NOT published yet";
      console.log(`${r.seq} | ${r.occurred_at.toISOString()} | ${r.name} | ${sent} | ${JSON.stringify(r.data)}`);
    }
  } finally {
    await db.end();
  }
}
