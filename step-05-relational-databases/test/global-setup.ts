import { deleteTestBranch } from "./neon-branch.ts";

// vitest.config.ts creates the run's Neon branch (the Worker's DATABASE_URL
// binding must be known before the Workers runtime starts). This deletes it
// when the run ends, whether the tests passed or failed.
export default function setup(): () => Promise<void> {
  return async () => {
    const branchId = process.env.TEST_NEON_BRANCH_ID;
    if (branchId) await deleteTestBranch(branchId);
  };
}
