import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

// Applies the D1 migrations (passed in by vitest.config.ts) to the test
// database before the tests run. Already-applied migrations are skipped.
const { TEST_MIGRATIONS } = env as Env & { TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1] };
await applyD1Migrations(env.DB, TEST_MIGRATIONS);
