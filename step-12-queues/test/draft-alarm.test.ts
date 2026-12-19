import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { DRAFT_TTL_MS, type UserState } from "../src/state/user-state";
import { userState } from "../src/state/user-state-stub";

/**
 * The draft alarm (step 11, prompt 6): a draft left untouched for 24 hours
 * is cleared by the object's own alarm, with no request needed.
 *
 * These talk to the object directly (no Neon): the tools already checked the
 * names, and the alarm only looks at the draft's age.
 */

const run = crypto.randomUUID().slice(0, 8);
const HOUR = 60 * 60 * 1000;

/** A fresh user's object with a one-line draft. */
async function withDraft(name: string) {
  const { stub, owner } = userState({ orgId: `org-${run}`, userId: name });
  await stub.addToDraft(owner, { customer: "Lahore Mart", lines: [{ product: "Sugar 1kg", quantity: 3 }] });
  return { stub, owner };
}

/** Moves the draft's last change back by ms, as if that much time had passed. */
async function ageDraft(stub: DurableObjectStub<UserState>, ms: number): Promise<void> {
  await runInDurableObject(stub, async (_instance: UserState, state) => {
    state.storage.sql.exec("UPDATE draft SET updated_at = updated_at - ?", ms);
  });
}

/** When the object's alarm is set for, or null. */
const alarmOf = (stub: DurableObjectStub<UserState>) =>
  runInDurableObject(stub, async (_instance: UserState, state) => state.storage.getAlarm());

describe("the draft alarm", () => {
  it("is set 24 hours after each change, and moved later by the next change", async () => {
    const before = Date.now();
    const { stub, owner } = await withDraft("set");
    const first = await alarmOf(stub);
    expect(first).toBeGreaterThanOrEqual(before + DRAFT_TTL_MS);
    expect(first).toBeLessThanOrEqual(Date.now() + DRAFT_TTL_MS);

    await new Promise((r) => setTimeout(r, 5));
    await stub.addToDraft(owner, { lines: [{ product: "Sugar 1kg", quantity: 1 }] });
    expect(await alarmOf(stub)).toBeGreaterThan(first!);
  });

  it("clears a draft untouched for 24 hours", async () => {
    const { stub, owner } = await withDraft("stale");
    await ageDraft(stub, DRAFT_TTL_MS + HOUR);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stub.getDraft(owner)).toMatchObject({ customer: null, lines: [], updated_at: null });
    // Nothing left to wake up for.
    expect(await alarmOf(stub)).toBeNull();
  });

  it("keeps a draft changed less than 24 hours ago, and sets the alarm for when it will be due", async () => {
    const { stub, owner } = await withDraft("fresh");
    await ageDraft(stub, 23 * HOUR);
    // The alarm fires early (as a retry or a clock difference could make it).
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const draft = await stub.getDraft(owner);
    expect(draft).toMatchObject({ customer: "Lahore Mart", lines: [{ product: "Sugar 1kg", quantity: 3 }] });
    // Rescheduled for about an hour from now: 24 hours after the last change.
    const next = await alarmOf(stub);
    expect(next).toBe(("updated_at" in draft ? draft.updated_at! : 0) + DRAFT_TTL_MS);
    expect(next! - Date.now()).toBeLessThanOrEqual(HOUR);
  });

  it("is safe to run twice (alarms are delivered at least once)", async () => {
    const { stub, owner } = await withDraft("twice");
    await ageDraft(stub, DRAFT_TTL_MS + HOUR);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    // A second delivery finds nothing to do; the empty draft stays empty.
    await runInDurableObject(stub, async (instance: UserState) => instance.alarm());
    expect(await stub.getDraft(owner)).toMatchObject({ lines: [], updated_at: null });
  });

  it("is removed when the draft is cleared or submitted, so an idle object isn't woken for nothing", async () => {
    const { stub, owner } = await withDraft("cleared");
    expect(await alarmOf(stub)).not.toBeNull();
    await stub.clearDraft(owner);
    expect(await alarmOf(stub)).toBeNull();

    await stub.addToDraft(owner, { customer: "Lahore Mart", lines: [{ product: "Sugar 1kg", quantity: 1 }] });
    await stub.beginSubmit(owner, "ALARM-1");
    await stub.finishSubmit(owner, "ALARM-1");
    expect(await alarmOf(stub)).toBeNull();
  });

  it("leaves the rate-limit count alone", async () => {
    const { stub, owner } = await withDraft("limit");
    await stub.checkWriteLimit(owner);
    await ageDraft(stub, DRAFT_TTL_MS + HOUR);
    await runDurableObjectAlarm(stub);
    expect(await stub.checkWriteLimit(owner)).toMatchObject({ allowed: true, remaining: 18 });
  });
});
