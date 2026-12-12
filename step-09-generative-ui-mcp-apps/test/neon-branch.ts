// Gives each test run its own throwaway Neon branch, so the tests run real SQL
// against real Postgres (a mock can't catch a wrong SQL statement) and never
// touch the step-09 branch you are graded on.
//
// Runs in Node, from vitest.config.ts (create) and test/global-setup.ts
// (delete), not inside the Workers runtime. Talks to the Neon API with fetch,
// so it needs no extra tool. Settings come from the git-ignored .env.migrate:
//   NEON_API_KEY        an API key from the Neon console (Account settings, API keys)
//   NEON_PROJECT_ID     the project's ID (Project settings, General)
//   NEON_PARENT_BRANCH  the branch to copy, step-09-dev by default
//   APP_DB_PASSWORD     stockroom_app's password (copied with the branch)

import { existsSync } from "node:fs";
import pg from "pg";
import { migrate } from "../scripts/migrate.ts";

const API = "https://console.neon.tech/api/v2";

function settings() {
  if (existsSync(".env.migrate")) process.loadEnvFile(".env.migrate");
  const apiKey = process.env.NEON_API_KEY;
  const projectId = process.env.NEON_PROJECT_ID;
  if (!apiKey || !projectId || apiKey.includes("replace-with") || projectId.includes("replace-with")) {
    throw new Error(
      "The tests need a Neon branch of their own. Set NEON_API_KEY and NEON_PROJECT_ID in .env.migrate (see env.migrate.example).",
    );
  }
  const appPassword = process.env.APP_DB_PASSWORD;
  if (!appPassword || appPassword.includes("replace-with")) {
    throw new Error("The tests connect as stockroom_app. Set APP_DB_PASSWORD in .env.migrate (see env.migrate.example).");
  }
  // The owner role and database, read from the dev branch's owner string, so
  // the test branch is reached the same way.
  const ownerUrl = process.env.DIRECT_DATABASE_URL;
  if (!ownerUrl || ownerUrl.includes("replace-with")) {
    throw new Error("Set DIRECT_DATABASE_URL in .env.migrate (see env.migrate.example): the tests read the owner role's name from it.");
  }
  const { username, pathname } = new URL(ownerUrl);
  return {
    apiKey,
    projectId,
    appPassword,
    ownerRole: decodeURIComponent(username),
    database: pathname.slice(1),
    parent: process.env.NEON_PARENT_BRANCH ?? "step-09-dev",
  };
}

async function neon<T>(apiKey: string, path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`${API}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", Accept: "application/json" },
  });
  if (!response.ok) throw new Error(`Neon API ${init.method ?? "GET"} ${path} failed: ${response.status} ${await response.text()}`);
  return (await response.json()) as T;
}

interface CreatedBranch {
  branch: { id: string };
}

/**
 * Creates the branch and applies the migrations. Returns two direct URLs:
 * - appUrl: as stockroom_app, the role Hyperdrive uses in production. The
 *   Worker's HYPERDRIVE binding connects with it during the tests.
 * - ownerUrl: as the owner, for tests that seed data or check the schema.
 */
export async function createTestBranch(): Promise<{ branchId: string; appUrl: string; ownerUrl: string }> {
  const { apiKey, projectId, appPassword, ownerRole, database, parent } = settings();
  const { branches } = await neon<{ branches: { id: string; name: string }[] }>(apiKey, `/projects/${projectId}/branches`);
  const parentBranch = branches.find((b) => b.name === parent);
  if (!parentBranch) throw new Error(`No branch named '${parent}' in Neon project ${projectId}.`);

  const created = await neon<CreatedBranch>(apiKey, `/projects/${projectId}/branches`, {
    method: "POST",
    body: JSON.stringify({
      branch: { name: `test-${Date.now()}`, parent_id: parentBranch.id },
      endpoints: [{ type: "read_write" }],
    }),
  });
  // Migrations need the direct connection (advisory lock). In production
  // Hyperdrive also connects to the direct host (it pools by itself), so
  // the tests use the direct host for the Worker too.
  // sslmode=verify-full: what pg does today for "require", written explicitly
  // so pg 9 (where "require" gets weaker) changes nothing and no warning shows.
  let direct: string;
  const app = new URL("postgresql://x");
  try {
    // The branch has two roles now (the owner and stockroom_app), so Neon no
    // longer returns a ready-made string when it creates it: ask for the owner's.
    const query = new URLSearchParams({ branch_id: created.branch.id, database_name: database, role_name: ownerRole, pooled: "false" });
    const { uri } = await neon<{ uri: string }>(apiKey, `/projects/${projectId}/connection_uri?${query}`);
    const owner = new URL(uri);
    owner.searchParams.delete("channel_binding");
    owner.searchParams.set("sslmode", "verify-full");
    direct = owner.toString();

    // The same host as stockroom_app, whose password the branch copied from its parent.
    app.href = direct;
    app.username = "stockroom_app";
    app.password = appPassword;
    // Hyperdrive's local mode takes sslmode=require (it checks the certificate itself).
    app.search = "?sslmode=require";

    await migrate(direct, undefined, () => {});
  } catch (error) {
    await deleteTestBranch(created.branch.id);
    throw error;
  }
  return { branchId: created.branch.id, appUrl: app.toString(), ownerUrl: direct };
}

/**
 * A second database on the same throwaway branch, standing in for a dedicated
 * (enterprise) company's own Neon database during the tests. It gets the same
 * migrations, and stockroom_app (a role of the whole branch) can log in to it
 * with the same password. In production the dedicated database is a separate
 * Neon project; to the Worker both are just another Hyperdrive binding.
 * Deleting the branch deletes it too.
 */
export async function createDedicatedTestDatabase(branch: { appUrl: string; ownerUrl: string }): Promise<{ appUrl: string; ownerUrl: string }> {
  const name = "dedicated_test";
  const db = new pg.Client({ connectionString: branch.ownerUrl });
  await db.connect();
  try {
    await db.query(`CREATE DATABASE ${name}`);
  } finally {
    await db.end();
  }
  const owner = new URL(branch.ownerUrl);
  owner.pathname = `/${name}`;
  const app = new URL(branch.appUrl);
  app.pathname = `/${name}`;
  await migrate(owner.toString(), undefined, () => {});
  return { appUrl: app.toString(), ownerUrl: owner.toString() };
}

export async function deleteTestBranch(branchId: string): Promise<void> {
  const { apiKey, projectId } = settings();
  await neon(apiKey, `/projects/${projectId}/branches/${branchId}`, { method: "DELETE" });
}
