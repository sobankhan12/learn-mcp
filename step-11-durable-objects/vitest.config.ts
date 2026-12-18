import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { createDedicatedTestDatabase, createTestBranch, deleteTestBranch } from "./test/neon-branch.ts";

// Runs the tests inside the real Workers runtime (workerd), using the same
// cloudflare.config.ts as `cf dev`, so tests see exactly what production runs.
export default defineConfig(async () => {
  // The D1 migrations, read here (in Node) and applied inside the test
  // runtime by test/apply-migrations.ts, so every test run starts from the
  // same schema the real database has.
  const migrations = await readD1Migrations("./migrations");

  // A fresh Neon branch for this run, with db/migrations applied, deleted by
  // test/global-setup.ts when the run ends (see test/neon-branch.ts).
  const branch = await createTestBranch();
  process.env.TEST_NEON_BRANCH_ID = branch.branchId;
  // The Worker's HYPERDRIVE binding connects here during the tests, as
  // stockroom_app, the same role the deployed Hyperdrive config uses. This
  // overrides the step-11-dev string in .env.
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = branch.appUrl;
  // The dedicated (enterprise) tier: a second database on the same branch,
  // reached through the HYPERDRIVE_ENTERPRISE_DEMO binding, as in production.
  const dedicated = await createDedicatedTestDatabase(branch).catch(async (error) => {
    await deleteTestBranch(branch.branchId);
    throw error;
  });
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE_DEMO = dedicated.appUrl;

  return {
    plugins: [
      cloudflareTest({
        // Read the Worker's name, bindings and entry point from cloudflare.config.ts.
        config: true,
        // No remote bindings (step 8). The AI binding would otherwise reach
        // Workers AI over the network with your Cloudflare login. Tests use
        // the deterministic test embedder instead (EMBEDDINGS below), so
        // embeddings need no network and no login, in CI too.
        remoteBindings: false,
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Fixed test values, so tests never depend on a local .dev.vars.
            BETTER_AUTH_URL: "http://localhost:8787",
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
            // The deterministic test embedder (src/embeddings/vectors.ts), never Workers AI.
            EMBEDDINGS: "test",
            // Test-only: the owner role, for seeding and schema checks (test/helpers/owner-db.ts).
            TEST_OWNER_DATABASE_URL: branch.ownerUrl,
            // Test-only: the owner role on the dedicated database, for seeding it.
            TEST_DEDICATED_OWNER_DATABASE_URL: dedicated.ownerUrl,
          },
        },
      }),
    ],
    // Tests talk to a real Neon database over the internet, so allow more
    // than the 5 s default for a test that opens several connections (each
    // tool call is now a transaction: BEGIN, set the company, query, COMMIT).
    // From step 7 every call also reads the company's placement first (a
    // second connection), and locally each new connection to Neon costs a
    // TLS handshake and login (seconds from far away; Hyperdrive pools them
    // in production), so a test making ten calls needs two minutes, and up
    // to five while the isolation suite (test/tenancy) runs beside it.
    test: { setupFiles: ["./test/apply-migrations.ts"], globalSetup: ["./test/global-setup.ts"], testTimeout: 300_000, hookTimeout: 300_000 },
  };
});
