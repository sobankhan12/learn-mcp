import { authFromEnv } from "../auth/auth";
import { forTenant } from "../db/tenant";
import { recordOrderEvents } from "../events/outbox";
import { armSweep, publishSoon } from "../events/queue";
import { saveOrderIn } from "../sales/save-order";
import { claimItem, findImport, recordFailedItems, settleItem, stopImport } from "../sales/imports";
import { backgroundContext, resolveWorkTenant, serviceContext } from "../tenant/context";
import { safeErrorSummary } from "../tools/errors";
import { type ImportBatch, type ImportItem, importBatchSchema } from "./plan";

/**
 * The CONSUMERS of the order-imports queue and its dead-letter queue (step 12,
 * QUEUES.md). src/index.ts sends each batch here by its queue name.
 *
 * Every message is acked or retried on its own, so one bad message never
 * makes the others in its batch run again.
 *
 * WHICH ERRORS RETRY, AND WHICH DON'T
 *
 *   Retry (msg.retry, with a growing delay; after 4 tries the message moves
 *   to the dead-letter queue):
 *     - anything THROWN while handling the message: Neon or Hyperdrive
 *       unreachable, a dropped connection, a timeout, a serialization failure
 *       or deadlock, D1 (the membership read) failing, the company's database
 *       binding missing. These may pass on their own, and the transaction
 *       rolled back, so trying again is safe. A bug in our code throws too;
 *       it ends in the dead-letter queue, whose consumer marks the orders
 *       failed, so nothing is silently lost.
 *
 *   Don't retry (ack): the same input would fail the same way every time.
 *     - one order can't be saved (an unknown customer or product, a used order
 *       number, a future date): that order is recorded as failed, with the
 *       reason, and the rest of the message goes on;
 *     - the person who started the import was removed from the company, or is
 *       no longer an admin: the import is stopped, with the reason;
 *     - the message doesn't match the schema, or names an import that isn't
 *       this company's and this user's: logged, and dropped.
 */

/** The queues this Worker consumes. The step number keeps later steps off them. */
export const ORDER_IMPORTS_QUEUE = "learn-mcp-step-15-order-imports";
export const ORDER_IMPORTS_DLQ = "learn-mcp-step-15-order-imports-dlq";

/** The delay before retry number `attempts` (1, 2, 3 ...): 30 s, 60 s, 120 s, at most 10 minutes. */
export function retryDelaySeconds(attempts: number): number {
  return Math.min(30 * 2 ** Math.max(0, attempts - 1), 600);
}

/** The part of a Message the consumer uses, so the tests can hand it plain objects. */
export interface QueueMessage {
  id: string;
  body: unknown;
  attempts: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

type Outcome = "acked" | "retried";

/** The main queue: save each message's orders, exactly once each. */
export async function consumeImportBatch(messages: readonly QueueMessage[], env: Env): Promise<Outcome[]> {
  const outcomes: Outcome[] = [];
  // One message after another: at most 5 run at once across the queue
  // (maxConcurrency), and each holds one database connection.
  for (const message of messages) outcomes.push(await settle(message, () => handleImportMessage(message.body, env)));
  return outcomes;
}

/** The dead-letter queue: messages whose retries ran out. Their unsettled orders are failed, so the import finishes. */
export async function consumeDeadLetters(messages: readonly QueueMessage[]): Promise<Outcome[]> {
  const outcomes: Outcome[] = [];
  for (const message of messages) outcomes.push(await settle(message, () => handleDeadLetter(message.body)));
  return outcomes;
}

/** Acks when the handler returns, retries with a growing delay when it throws. */
async function settle(message: QueueMessage, handle: () => Promise<void>): Promise<Outcome> {
  try {
    await handle();
    message.ack();
    return "acked";
  } catch (error) {
    const delaySeconds = retryDelaySeconds(message.attempts);
    console.error(JSON.stringify({ event: "import_message_retry", messageId: message.id, attempts: message.attempts, delaySeconds, ...safeErrorSummary(error) }));
    message.retry({ delaySeconds });
    return "retried";
  }
}

/** Parses a message, or logs why it can't be used (never its contents) and returns null. */
function parseMessage(body: unknown, queue: string): ImportBatch | null {
  const parsed = importBatchSchema.safeParse(body);
  if (parsed.success) return parsed.data;
  console.error(JSON.stringify({ event: "import_message_invalid", queue, issues: parsed.error.issues.slice(0, 3).map((i) => `${i.path.join(".")}: ${i.code}`) }));
  return null;
}

const log = (event: string, batch: ImportBatch, extra: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ event, orgId: batch.tenant.orgId, importId: batch.importId, batch: batch.batch, requestId: batch.tenant.requestId, ...extra }));

/** The reason an order's message failed, as recorded for the user. */
const failText = (error: { content: { text: string }[] }) => error.content[0]?.text ?? "It could not be saved.";

async function handleImportMessage(body: unknown, env: Env): Promise<void> {
  const batch = parseMessage(body, ORDER_IMPORTS_QUEUE);
  if (!batch) return; // ack: the same message can never pass

  // 1. Who is this work for, NOW? Membership and role are read from D1 again,
  //    never taken from the message: the person may have been removed or
  //    demoted since the import was queued. A thrown error (D1 down) retries.
  const found = await resolveWorkTenant(authFromEnv(env), batch.tenant);
  if (!found.ok && found.reason === "database_unbound") throw new Error("The company's database binding is not bound in this Worker.");
  if (!found.ok || found.tenant.role !== "admin") {
    const why = !found.ok && found.reason === "not_member" ? "is no longer a member of this company" : "is no longer an admin of this company";
    await stop(batch, `Stopped: the person who started this import ${why}, so no more orders were saved.`);
    return; // ack
  }

  // 2. Save the orders in ONE transaction on the company's own database,
  //    through forTenant: the tenant router picks the database and
  //    row-level security applies, exactly as for the tools.
  const ctx = backgroundContext(found.tenant);
  await armSweep(batch.tenant);
  const result = await forTenant(ctx, async (db, { orgId }) => {
    // The import must be this company's and this user's.
    const run = await findImport(db, orgId, batch.importId, batch.tenant.userId);
    if (!run) return { kind: "foreign" as const };
    if (run.status === "stopped") {
      await recordFailedItems(db, orgId, batch.importId, failedItems(batch.items, `Not saved: the import was stopped. ${run.stop_reason ?? ""}`.trim()));
      return { kind: "stopped" as const };
    }
    let saved = 0;
    let failed = 0;
    let skipped = 0;
    const dates: string[] = [];
    for (const item of batch.items) {
      // The idempotency key (import, item): only the first delivery to reach
      // an item saves its order. The claim and the order commit together, or
      // not at all, so a retried or duplicated message can't save it twice.
      if (!(await claimItem(db, orgId, batch.importId, item))) {
        skipped++;
        continue;
      }
      const order = await saveOrderIn(db, orgId, { order_number: item.order_number, customer: item.customer, order_date: item.order_date, lines: item.lines });
      if (order.ok && order.orderId) {
        await settleItem(db, orgId, batch.importId, item.item, { orderId: order.orderId });
        saved++;
        dates.push(order.order.order_date);
      } else {
        await settleItem(db, orgId, batch.importId, item.item, { reason: order.ok ? "It could not be saved." : failText(order.error) });
        failed++;
      }
    }
    // Step 15: imported orders count towards the monthly target, checked once
    // for the whole message. They don't each send order.created.
    const events = await recordOrderEvents(db, batch.tenant, { announce: [], dates });
    return { kind: "done" as const, saved, failed, skipped, events };
  });

  if (result.kind === "foreign") {
    // The envelope and the import don't match: a forged or broken message.
    console.error(JSON.stringify({ event: "import_message_foreign", orgId: batch.tenant.orgId, importId: batch.importId, requestId: batch.tenant.requestId }));
    return; // ack
  }
  if (result.kind === "stopped") return log("import_batch_skipped_stopped", batch);
  if (result.events > 0) await publishSoon(batch.tenant);
  log("import_batch_done", batch, { saved: result.saved, failed: result.failed, skipped: result.skipped });
}

/** The import is stopped (as the system, with no person's authority), and this message's orders fail with the reason. */
async function stop(batch: ImportBatch, reason: string): Promise<void> {
  const ctx = await serviceContext(batch.tenant);
  const stopped = await forTenant(ctx, async (db, { orgId }) => {
    const run = await findImport(db, orgId, batch.importId, batch.tenant.userId);
    if (!run) return false;
    await stopImport(db, orgId, batch.importId, batch.tenant.userId, reason);
    // The reason the import actually stopped with (an earlier message may have stopped it first).
    const finalReason = run.status === "stopped" ? (run.stop_reason ?? reason) : reason;
    await recordFailedItems(db, orgId, batch.importId, failedItems(batch.items, `Not saved: ${finalReason}`));
    return true;
  });
  if (!stopped) {
    console.error(JSON.stringify({ event: "import_message_foreign", orgId: batch.tenant.orgId, importId: batch.importId, requestId: batch.tenant.requestId }));
    return;
  }
  log("import_stopped", batch, { actor: "system", reason });
}

async function handleDeadLetter(body: unknown): Promise<void> {
  const batch = parseMessage(body, ORDER_IMPORTS_DLQ);
  if (!batch) return;
  // As the system: no order is saved here, only the outcome of the orders the
  // main consumer never settled. Settled orders keep their outcome
  // (ON CONFLICT DO NOTHING), so an order saved on an earlier try stays done.
  const ctx = await serviceContext(batch.tenant);
  const known = await forTenant(ctx, async (db, { orgId }) => {
    if (!(await findImport(db, orgId, batch.importId, batch.tenant.userId))) return false;
    await recordFailedItems(
      db,
      orgId,
      batch.importId,
      failedItems(batch.items, "Not saved: it still failed after 4 tries (a temporary problem, such as the database being unreachable). Import this order again."),
    );
    return true;
  });
  if (!known) {
    console.error(JSON.stringify({ event: "import_message_foreign", queue: ORDER_IMPORTS_DLQ, orgId: batch.tenant.orgId, importId: batch.importId }));
    return;
  }
  log("import_dead_letter", batch, { actor: "system", items: batch.items.length });
}

const failedItems = (items: ImportItem[], reason: string) =>
  items.map((i) => ({ item: i.item, csv_lines: i.csv_lines, order_number: i.order_number, reason: reason.slice(0, 500) }));
