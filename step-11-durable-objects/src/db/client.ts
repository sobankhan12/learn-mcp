import { env } from "cloudflare:workers";
import { Client } from "pg";

/**
 * The one place the Worker opens a connection to Neon.
 *
 * Each call opens a fresh pg Client, runs `work`, and closes the client, so
 * no connection (and no data) outlives the request. A Worker may run in any
 * data centre and is stopped between requests, so a long-lived pool here
 * would only leak connections. Opening a Client is cheap here because it
 * connects to Hyperdrive, which holds the real, warm connections to Neon (and
 * pools them per transaction), so the TLS handshake and login to Neon happen
 * once per pooled connection, not once per request.
 *
 * `database` is the Hyperdrive binding to use: the shared database unless the
 * tenant router (src/db/router.ts) says the company has its own. Tools never
 * pass it; forTenant() does.
 *
 * Hyperdrive logs in as the connector role stockroom_app (db/migrations/0006),
 * which can read and write rows but can never change the schema or bypass
 * row-level security. Its connection string comes from the binding and is
 * never logged or returned to a tool. Locally it points at the step-07-dev
 * branch (see .dev.vars.example).
 */
export async function withDb<T>(work: (db: Client) => Promise<T>, database: Hyperdrive = env.HYPERDRIVE): Promise<T> {
  const db = new Client({ connectionString: database.connectionString });

  // Without a listener, an error on an idle connection (Neon restarting, a
  // network drop) is an unhandled 'error' event that crashes the request.
  // With it, the error is logged and the query in flight fails normally, so
  // the tool can return a recoverable error instead.
  // After we close the connection ourselves, the socket's "closed" error is
  // expected, so only errors before that are logged.
  let closing = false;
  db.on("error", (error) => {
    if (!closing) console.error("Neon connection error:", error.message);
  });

  await db.connect();
  try {
    return await work(db);
  } finally {
    // Close even when the work failed, so connections never pile up on Neon.
    closing = true;
    await db.end().catch((error: Error) => console.error("Closing the Neon connection failed:", error.message));
  }
}
