/**
 * For the Better Auth CLI only (`npx auth generate`); the Worker never loads it.
 *
 * The CLI runs in Node, where there is no D1 binding and no `cloudflare:workers`
 * module. So it builds the same auth config through the shared createAuth()
 * factory, with an empty in-memory SQLite database in place of D1. D1 is
 * SQLite too, so the CLI compares the plugins' schema with an empty database
 * and writes the full CREATE TABLE SQL, which we save as a D1 migration.
 *
 *   npx auth generate --config auth.config.ts --output migrations/0001_better_auth.sql
 */
import { DatabaseSync } from "node:sqlite";
import { createAuth } from "./src/auth/auth";

export const auth = createAuth({
  database: new DatabaseSync(":memory:"),
  baseURL: "http://localhost:8787",
  // Only used to build the config; nothing is signed or stored.
  secret: "cli-schema-generation-only-not-a-real-secret",
});
