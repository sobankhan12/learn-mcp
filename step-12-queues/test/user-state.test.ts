import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { REFUSED } from "../src/state/user-state";
import { userState } from "../src/state/user-state-stub";
import { tenantObjectName } from "../src/tenant/keys";

/**
 * UserState (step 11, prompt 3): one object per signed-in user in a company,
 * named only from the verified company and user IDs.
 *
 * Each test uses its own IDs: objects keep their storage for the whole test
 * run, so fresh names keep the tests independent of each other.
 */

const run = crypto.randomUUID().slice(0, 8);

describe("UserState naming", () => {
  it("uses the tenant helper's name, org:<orgId>:user:<userId>", () => {
    expect(tenantObjectName({ orgId: "orgA", userId: "user1" })).toBe("org:orgA:user:user1");
  });

  it("gives the same user ID in two companies two different objects", async () => {
    // The same user ID in two companies: for example one person in two
    // companies, or two dedicated databases that happen to issue the same ID.
    const userId = `same-user-${run}`;
    const inA = userState({ orgId: `orgA-${run}`, userId });
    const inB = userState({ orgId: `orgB-${run}`, userId });

    // Different names give different object IDs, so different storage.
    expect(inA.stub.id.equals(inB.stub.id)).toBe(false);

    // Each object records its own owner on first use, and keeps it.
    const ownerA = await inA.stub.owner(inA.owner);
    const ownerB = await inB.stub.owner(inB.owner);
    expect(ownerA).toMatchObject({ orgId: `orgA-${run}`, userId });
    expect(ownerB).toMatchObject({ orgId: `orgB-${run}`, userId });
    expect(await inA.stub.owner(inA.owner)).toEqual(ownerA);
  });

  it("gives the same user in the same company the same object on every call", async () => {
    const tenant = { orgId: `orgC-${run}`, userId: `user-${run}` };
    const first = userState(tenant);
    const second = userState(tenant);
    expect(first.stub.id.equals(second.stub.id)).toBe(true);
    expect(await second.stub.owner(second.owner)).toEqual(await first.stub.owner(first.owner));
  });

  it("refuses a caller from another company, even with the same user ID", async () => {
    const userId = `same-user-guard-${run}`;
    const inA = userState({ orgId: `orgD-${run}`, userId });
    await inA.stub.owner(inA.owner);

    // Simulates a bug that reached company D's object while acting for
    // company E: the object's own owner check refuses it.
    expect(await inA.stub.owner({ orgId: `orgE-${run}`, userId })).toEqual(REFUSED);
    // ...and still belongs to company D afterwards.
    expect(await inA.stub.owner(inA.owner)).toMatchObject({ orgId: `orgD-${run}`, userId });
  });

  it("can't be pointed at another company with a crafted ID", () => {
    // IDs can't contain ":", so "orgA:user:x" can't pretend to be a name prefix.
    expect(() => tenantObjectName({ orgId: "orgA:user:x", userId: "y" })).toThrow();
    expect(() => userState({ orgId: "orgA", userId: "x:org:orgB" })).toThrow();
  });

  it("is bound in this Worker", () => {
    expect(env.USER_STATE).toBeDefined();
  });
});
