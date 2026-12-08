import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { createTestBranch } from "./test/neon-branch.ts";

// Runs the tests inside the real Workers runtime (workerd), using the same
// wrangler.jsonc as `wrangler dev`, so tests see exactly what production runs.
export default defineConfig(async () => {
  // The D1 migrations, read here (in Node) and applied inside the test
  // runtime by test/apply-migrations.ts, so every test run starts from the
  // same schema the real database has.
  const migrations = await readD1Migrations("./migrations");

  // A fresh Neon branch for this run, with db/migrations applied, deleted by
  // test/global-setup.ts when the run ends (see test/neon-branch.ts).
  const branch = await createTestBranch();
  process.env.TEST_NEON_BRANCH_ID = branch.branchId;

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Fixed test values, so tests never depend on a local .dev.vars.
            BETTER_AUTH_URL: "http://localhost:8787",
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
            DATABASE_URL: branch.databaseUrl,
          },
        },
      }),
    ],
    // Tests talk to a real Neon database over the internet, so allow more
    // than the 5 s default for a test that opens several connections.
    test: { setupFiles: ["./test/apply-migrations.ts"], globalSetup: ["./test/global-setup.ts"], testTimeout: 30_000 },
  };
});
