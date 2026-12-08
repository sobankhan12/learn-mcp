// Gives each test run its own throwaway Neon branch, so the tests run real SQL
// against real Postgres (a mock can't catch a wrong SQL statement) and never
// touch the step-05 branch you are graded on.
//
// Runs in Node, from vitest.config.ts (create) and test/global-setup.ts
// (delete), not inside the Workers runtime. Talks to the Neon API with fetch,
// so it needs no extra tool. Settings come from the git-ignored .env.migrate:
//   NEON_API_KEY        an API key from the Neon console (Account settings, API keys)
//   NEON_PROJECT_ID     the project's ID (Project settings, General)
//   NEON_PARENT_BRANCH  the branch to copy, step-05 by default

import { existsSync } from "node:fs";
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
  return { apiKey, projectId, parent: process.env.NEON_PARENT_BRANCH ?? "step-05" };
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
  connection_uris: { connection_uri: string; connection_parameters: { host: string; pooler_host: string } }[];
}

/** Creates the branch, applies the migrations, returns its pooled URL for the Worker. */
export async function createTestBranch(): Promise<{ branchId: string; databaseUrl: string }> {
  const { apiKey, projectId, parent } = settings();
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
  const uri = created.connection_uris[0];
  if (!uri) throw new Error("Neon created the test branch but returned no connection string.");

  // Migrations need the direct connection (advisory lock); the Worker uses the pooled one.
  // sslmode=verify-full: what pg does today for "require", written explicitly
  // so pg 9 (where "require" gets weaker) changes nothing and no warning shows.
  const direct = uri.connection_uri.replace("sslmode=require", "sslmode=verify-full");
  const pooled = direct.replace(uri.connection_parameters.host, uri.connection_parameters.pooler_host);
  try {
    await migrate(direct, undefined, () => {});
  } catch (error) {
    await deleteTestBranch(created.branch.id);
    throw error;
  }
  return { branchId: created.branch.id, databaseUrl: pooled };
}

export async function deleteTestBranch(branchId: string): Promise<void> {
  const { apiKey, projectId } = settings();
  await neon(apiKey, `/projects/${projectId}/branches/${branchId}`, { method: "DELETE" });
}
