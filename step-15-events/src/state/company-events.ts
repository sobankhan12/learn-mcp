import { DurableObject } from "cloudflare:workers";
import type { EventName } from "../events/definitions";
import { readUnpublished } from "../events/outbox";
import { sendPublish } from "../events/queue";
import { type DeliveryError, randomId, type SignedMessage, signMessage } from "../events/webhook";
import { serviceContext } from "../tenant/context";
import { type TenantEnvelope, tenantEnvelopeSchema } from "../tenant/keys";
import { safeErrorSummary } from "../tools/errors";
import { type ObjectOwner, objectOwnerSchema, type Refused, REFUSED } from "./user-state";

/**
 * CompanyEvents (step 15): one Durable Object per company, named org:<orgId>.
 * It holds the webhook subscriptions of the company's members, and a ledger of
 * what was sent to each. The events themselves stay in Neon (the outbox).
 *
 * Why per company and not in each member's UserState: both events concern the
 * whole company, so one call here finds every subscriber. The price is that
 * one object holds every member's signing secrets. So:
 *   - every method takes the verified company, and refuses another one;
 *   - a member's methods touch only rows with that member's user ID;
 *   - secrets never leave: the object signs a message itself and hands back
 *     the signature. No method returns a secret, and nothing logs one.
 *
 * Methods that change something run their SQL with no await in between, so two
 * calls arriving together can't see each other half done.
 */

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

export const MAX_SUBSCRIPTIONS_PER_USER = 10;
/** A subscription ends after a day at most unless it is renewed, so forgotten ones clean themselves up. */
export const MAX_TTL_MS = DAY;
export const MIN_TTL_MS = 5 * MINUTE;
/** How long an address that answered the challenge needn't answer it again for the same user. */
const VERIFIED_MS = 7 * DAY;
/** After a change of secret, the old one signs too for this long. */
const OLD_SECRET_MS = 10 * MINUTE;
/** While one queue message is sending a delivery, a duplicate of it must wait this long. */
const LEASE_MS = MINUTE;
/** A pending delivery nobody has touched for this long lost its queue message, so a renewal queues it again. */
const STALE_MS = 15 * MINUTE;
/** Finished ledger rows are kept long enough to recognise a late duplicate. */
const LEDGER_MS = 2 * DAY;
/** The outbox sweep runs this long after an order. */
export const SWEEP_MS = 2 * MINUTE;

/** What makes two subscriptions the same one (with the user). */
export interface SubscriptionKey {
  event: EventName;
  /** Checked against the event type; always {} so far. */
  arguments: Record<string, unknown>;
  url: string;
}

export interface NewSubscription extends SubscriptionKey {
  secret: string;
  /** The client's wish, in ms. null and undefined both get our longest. */
  ttlMs: number | null | undefined;
  /** Send events after this number. Ignored when the subscription is already live. */
  startSeq: number;
}

export interface DeliveryStatus {
  active: true;
  lastDeliveryAt: string | null;
  lastError: DeliveryError | null;
  failedSince?: string;
}

export interface Subscribed {
  id: string;
  /** False for a new subscription, true when this call renewed a live one. */
  renewed: boolean;
  expiresAt: number;
  /** Everything up to here has been received or given up on, so the client may save it. */
  cursor: number;
  /** Set until backfill() has run: the events after this number still have to be added. */
  backfillAfter: number | null;
  status: DeliveryStatus;
}

export type Claim =
  /** Finished already, or its subscription has ended. Nothing to send. */
  | { state: "gone" }
  /** Another copy of the message is sending it right now. */
  | { state: "busy" }
  | { state: "ready"; seq: number; cursor: number };

/** How one try ended. "abandoned": it won't be tried again. */
export type Outcome = { result: "delivered" } | { result: "failed" | "abandoned"; error: DeliveryError | null };

type SubscriptionRow = {
  id: string;
  user_id: string;
  event: string;
  url: string;
  secret: string;
  old_secret: string | null;
  old_secret_until: number | null;
  start_seq: number;
  seen_seq: number;
  backfilled: number;
  expires_at: number;
  last_delivery_at: number | null;
  last_error: DeliveryError | null;
  failed_since: number | null;
};

type DeliveryRow = { id: string; subscription_id: string; seq: number; webhook_id: string; state: string; leased_until: number };

/** Our own ID for a subscription: the same key always gives the same ID. It is a label, and opens nothing. */
export async function subscriptionId(owner: ObjectOwner, key: SubscriptionKey): Promise<string> {
  const args = Object.fromEntries(Object.entries(key.arguments).sort(([a], [b]) => (a < b ? -1 : 1)));
  const text = JSON.stringify([owner.orgId, owner.userId, key.url, key.event, args]);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return `sub_${[...hash.slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export class CompanyEvents extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS company (
          only_row INTEGER PRIMARY KEY CHECK (only_row = 1),
          org_id   TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS subscriptions (
          id               TEXT PRIMARY KEY,
          user_id          TEXT NOT NULL,
          event            TEXT NOT NULL,
          url              TEXT NOT NULL,
          secret           TEXT NOT NULL,
          old_secret       TEXT,
          old_secret_until INTEGER,
          start_seq        INTEGER NOT NULL, -- events after this number are sent
          seen_seq         INTEGER NOT NULL, -- events up to this number are in the ledger
          backfilled       INTEGER NOT NULL DEFAULT 0,
          expires_at       INTEGER NOT NULL,
          last_delivery_at INTEGER,
          last_error       TEXT,
          failed_since     INTEGER
        );
        CREATE TABLE IF NOT EXISTS deliveries (
          id              TEXT PRIMARY KEY,
          subscription_id TEXT NOT NULL,
          seq             INTEGER NOT NULL,
          webhook_id      TEXT NOT NULL, -- the same on every retry, so the receiver can drop a copy
          state           TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'delivered', 'abandoned')),
          leased_until    INTEGER NOT NULL DEFAULT 0,
          touched_at      INTEGER NOT NULL DEFAULT 0,
          created_at      INTEGER NOT NULL,
          UNIQUE (subscription_id, seq) -- one delivery per event and subscription, however often it is published
        );
        CREATE TABLE IF NOT EXISTS verified (
          user_id     TEXT NOT NULL,
          url         TEXT NOT NULL,
          verified_at INTEGER NOT NULL,
          PRIMARY KEY (user_id, url)
        );
        CREATE TABLE IF NOT EXISTS sweep (
          only_row INTEGER PRIMARY KEY CHECK (only_row = 1),
          due_at   INTEGER NOT NULL,
          armed_at INTEGER NOT NULL,
          failures INTEGER NOT NULL DEFAULT 0,
          tenant   TEXT NOT NULL
        );`);
    });
  }

  // ---- Shared by every method ------------------------------------------------

  /** Records the company on first use, and refuses any other from then on. */
  private isCompany(orgId: string): boolean {
    const sql = this.ctx.storage.sql;
    const row = sql.exec<{ org_id: string }>("SELECT org_id FROM company").toArray()[0];
    if (row) return row.org_id === orgId;
    sql.exec("INSERT INTO company (only_row, org_id) VALUES (1, ?)", orgId);
    return true;
  }

  /** The checked owner, or null when the call is for another company. Also clears out what has expired. */
  private enter(caller: ObjectOwner): ObjectOwner | null {
    const { orgId, userId } = caller;
    const owner = objectOwnerSchema.parse({ orgId, userId });
    if (!this.isCompany(owner.orgId)) return null;
    this.cleanUp();
    return owner;
  }

  private cleanUp(): void {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    sql.exec("DELETE FROM subscriptions WHERE expires_at <= ?", now);
    sql.exec("DELETE FROM deliveries WHERE subscription_id NOT IN (SELECT id FROM subscriptions) OR (state <> 'pending' AND created_at < ?)", now - LEDGER_MS);
    sql.exec("DELETE FROM verified WHERE verified_at < ?", now - VERIFIED_MS);
    sql.exec("UPDATE subscriptions SET old_secret = NULL, old_secret_until = NULL WHERE old_secret_until <= ?", now);
  }

  private subscription(id: string): SubscriptionRow | undefined {
    return this.ctx.storage.sql.exec<SubscriptionRow>("SELECT * FROM subscriptions WHERE id = ?", id).toArray()[0];
  }

  /** A delivery and its subscription, only if both belong to this user. */
  private delivery(owner: ObjectOwner, deliveryId: string): { row: DeliveryRow; sub: SubscriptionRow } | null {
    const row = this.ctx.storage.sql.exec<DeliveryRow>("SELECT * FROM deliveries WHERE id = ?", deliveryId).toArray()[0];
    const sub = row && this.subscription(row.subscription_id);
    return row && sub && sub.user_id === owner.userId ? { row, sub } : null;
  }

  /** The number just before the oldest event still waiting to be received; with none waiting, the newest one seen. */
  private safeCursor(sub: SubscriptionRow, before = Number.MAX_SAFE_INTEGER): number {
    if (!sub.backfilled) return sub.start_seq;
    const { oldest } = this.ctx.storage.sql
      .exec<{ oldest: number | null }>("SELECT min(seq) AS oldest FROM deliveries WHERE subscription_id = ? AND state = 'pending' AND seq < ?", sub.id, before)
      .one();
    return oldest === null ? sub.seen_seq : oldest - 1;
  }

  private statusOf(sub: SubscriptionRow): DeliveryStatus {
    const iso = (at: number | null) => (at === null ? null : new Date(at).toISOString());
    const failedSince = iso(sub.failed_since);
    return { active: true, lastDeliveryAt: iso(sub.last_delivery_at), lastError: sub.last_error, ...(failedSince && { failedSince }) };
  }

  /** An object has one alarm, so it is set for whichever comes first: the sweep, or a subscription to expire. */
  private async setNextAlarm(): Promise<void> {
    const { next } = this.ctx.storage.sql
      .exec<{ next: number | null }>("SELECT min(at) AS next FROM (SELECT due_at AS at FROM sweep UNION ALL SELECT min(expires_at) AS at FROM subscriptions)")
      .one();
    if (next === null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(next);
  }

  // ---- A member's subscriptions ------------------------------------------------

  /** Has this user's address answered the challenge? One user's answer never counts for another. */
  async isVerified(caller: ObjectOwner, url: string): Promise<boolean> {
    const owner = this.enter(caller);
    if (!owner) return false;
    return this.ctx.storage.sql.exec("SELECT 1 FROM verified WHERE user_id = ? AND url = ?", owner.userId, url).toArray().length > 0;
  }

  /** Remembers that the address answered. Only src/events/subscribe.ts calls this, right after it did. */
  async setVerified(caller: ObjectOwner, url: string): Promise<void> {
    const owner = this.enter(caller);
    if (!owner) return;
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO verified (user_id, url, verified_at) VALUES (?, ?, ?)", owner.userId, url, Date.now());
  }

  /** Creates the subscription, or renews it if the same user, event and address already has one. */
  async subscribe(caller: ObjectOwner, input: NewSubscription): Promise<Subscribed | Refused | { limit: number } | { unverified: true }> {
    const id = await subscriptionId(caller, input);
    const owner = this.enter(caller);
    if (!owner) return REFUSED;
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    const expiresAt = now + Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, input.ttlMs ?? MAX_TTL_MS));

    const existing = this.subscription(id);
    if (existing) {
      if (existing.secret !== input.secret) {
        sql.exec("UPDATE subscriptions SET old_secret = secret, old_secret_until = ?, secret = ? WHERE id = ?", now + OLD_SECRET_MS, input.secret, id);
      }
      sql.exec("UPDATE subscriptions SET expires_at = ? WHERE id = ?", expiresAt, id);
    } else {
      // Checked here too, so no path can store an address that never agreed.
      if (sql.exec("SELECT 1 FROM verified WHERE user_id = ? AND url = ?", owner.userId, input.url).toArray().length === 0) return { unverified: true };
      const { n } = sql.exec<{ n: number }>("SELECT count(*) AS n FROM subscriptions WHERE user_id = ?", owner.userId).one();
      if (n >= MAX_SUBSCRIPTIONS_PER_USER) return { limit: MAX_SUBSCRIPTIONS_PER_USER };
      sql.exec(
        "INSERT INTO subscriptions (id, user_id, event, url, secret, start_seq, seen_seq, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        id,
        owner.userId,
        input.event,
        input.url,
        input.secret,
        input.startSeq,
        input.startSeq,
        expiresAt,
      );
    }
    const sub = this.subscription(id)!;
    const answer: Subscribed = {
      id,
      renewed: existing !== undefined,
      expiresAt,
      cursor: this.safeCursor(sub),
      backfillAfter: sub.backfilled ? null : sub.start_seq,
      status: this.statusOf(sub),
    };
    await this.setNextAlarm();
    return answer;
  }

  /**
   * The second half of subscribing: adds the events after the start that were
   * published before the subscription existed (the caller read them from Neon),
   * and returns the deliveries that need a queue message. For a live
   * subscription it returns only those whose message was lost.
   */
  async backfill(caller: ObjectOwner, id: string, found: { seqs: number[]; upTo: number } | null): Promise<string[]> {
    const owner = this.enter(caller);
    const sub = this.subscription(id);
    if (!owner || !sub || sub.user_id !== owner.userId) return [];
    if (found) {
      for (const seq of found.seqs) this.addDelivery(sub.id, seq);
      this.ctx.storage.sql.exec("UPDATE subscriptions SET backfilled = 1, seen_seq = max(seen_seq, ?) WHERE id = ?", found.upTo, id);
    }
    return this.ctx.storage.sql
      .exec<{ id: string }>("SELECT id FROM deliveries WHERE subscription_id = ? AND state = 'pending' AND touched_at < ? ORDER BY seq", id, Date.now() - STALE_MS)
      .toArray()
      .map((r) => r.id);
  }

  /** Ends the caller's own subscription. False when they have no such subscription. */
  async unsubscribe(caller: ObjectOwner, key: SubscriptionKey): Promise<boolean> {
    const id = await subscriptionId(caller, key);
    const owner = this.enter(caller);
    if (!owner || this.subscription(id)?.user_id !== owner.userId) return false;
    this.remove(id);
    await this.setNextAlarm();
    return true;
  }

  private remove(id: string): void {
    this.ctx.storage.sql.exec("DELETE FROM deliveries WHERE subscription_id = ?", id);
    this.ctx.storage.sql.exec("DELETE FROM subscriptions WHERE id = ?", id);
  }

  // ---- Fan-out and delivery (the queue consumer) ---------------------------------

  private addDelivery(subscriptionId: string, seq: number): void {
    this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO deliveries (id, subscription_id, seq, webhook_id, created_at) VALUES (?, ?, ?, ?, ?)",
      crypto.randomUUID(),
      subscriptionId,
      seq,
      `msg_${randomId()}`,
      Date.now(),
    );
  }

  /**
   * Adds one delivery for each new event and each subscription to it, and
   * returns the unfinished ones. Calling it twice with the same events adds
   * nothing the second time.
   */
  async fanOut(orgId: string, events: { seq: number; name: string }[]): Promise<{ deliveryId: string; userId: string; seq: number }[]> {
    if (!this.isCompany(orgId) || events.length === 0) return [];
    this.cleanUp();
    const sql = this.ctx.storage.sql;
    const newest = Math.max(...events.map((e) => e.seq));
    const seqs = new Set(events.map((e) => e.seq));
    const out: { deliveryId: string; userId: string; seq: number }[] = [];
    for (const sub of sql.exec<SubscriptionRow>("SELECT * FROM subscriptions").toArray()) {
      for (const event of events) if (event.name === sub.event && event.seq > sub.start_seq) this.addDelivery(sub.id, event.seq);
      sql.exec("UPDATE subscriptions SET seen_seq = max(seen_seq, ?) WHERE id = ?", newest, sub.id);
      const pending = sql.exec<{ id: string; seq: number }>("SELECT id, seq FROM deliveries WHERE subscription_id = ? AND state = 'pending' ORDER BY seq", sub.id).toArray();
      for (const row of pending) if (seqs.has(row.seq)) out.push({ deliveryId: row.id, userId: sub.user_id, seq: row.seq });
    }
    return out;
  }

  /** Reserves a delivery for one queue message, so two copies of the message never send it at the same time. */
  async claim(caller: ObjectOwner, deliveryId: string): Promise<Claim> {
    const owner = this.enter(caller);
    const found = owner && this.delivery(owner, deliveryId);
    if (!found || found.row.state !== "pending") return { state: "gone" };
    const now = Date.now();
    if (found.row.leased_until > now) return { state: "busy" };
    this.ctx.storage.sql.exec("UPDATE deliveries SET leased_until = ?, touched_at = ? WHERE id = ?", now + LEASE_MS, now, deliveryId);
    const { seq } = found.row;
    // This event's own number is safe to save only once every earlier one is finished.
    return { state: "ready", seq, cursor: Math.min(seq, this.safeCursor(found.sub, seq)) };
  }

  /** The delivery as a signed message. Signing happens here so the secret stays here. */
  async sign(caller: ObjectOwner, deliveryId: string, body: string): Promise<SignedMessage | null> {
    const owner = this.enter(caller);
    const found = owner && this.delivery(owner, deliveryId);
    if (!found) return null;
    return signMessage({ url: found.sub.url, subscriptionId: found.sub.id, webhookId: found.row.webhook_id, body, secrets: secretsOf(found.sub) });
  }

  /** Records how a try ended. */
  async finish(caller: ObjectOwner, deliveryId: string, outcome: Outcome): Promise<void> {
    const owner = this.enter(caller);
    const found = owner && this.delivery(owner, deliveryId);
    if (!found || found.row.state !== "pending") return;
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    sql.exec(
      "UPDATE deliveries SET state = ?, leased_until = 0, touched_at = ? WHERE id = ?",
      outcome.result === "failed" ? "pending" : outcome.result,
      now,
      deliveryId,
    );
    if (outcome.result === "delivered") {
      sql.exec("UPDATE subscriptions SET last_delivery_at = ?, last_error = NULL, failed_since = NULL WHERE id = ?", now, found.sub.id);
    } else if (outcome.error) {
      sql.exec("UPDATE subscriptions SET last_error = ?, failed_since = coalesce(failed_since, ?) WHERE id = ?", outcome.error, now, found.sub.id);
    }
  }

  /**
   * The user has left the company: deletes all their subscriptions and
   * verified addresses, and returns one signed "terminated" message for each.
   */
  async endUser(caller: ObjectOwner): Promise<SignedMessage[]> {
    const owner = this.enter(caller);
    if (!owner) return [];
    const subs = this.ctx.storage.sql.exec<SubscriptionRow>("SELECT * FROM subscriptions WHERE user_id = ?", owner.userId).toArray();
    // Deleted before anything is awaited, so no other call can still send to them.
    for (const sub of subs) this.remove(sub.id);
    this.ctx.storage.sql.exec("DELETE FROM verified WHERE user_id = ?", owner.userId);
    const body = JSON.stringify({ type: "terminated", error: { code: -32024, message: "Forbidden", data: { reason: "Access revoked" } } });
    const messages: SignedMessage[] = [];
    for (const sub of subs) {
      messages.push(await signMessage({ url: sub.url, subscriptionId: sub.id, webhookId: `msg_terminated_${randomId()}`, body, secrets: secretsOf(sub) }));
    }
    await this.setNextAlarm();
    return messages;
  }

  // ---- The outbox sweep --------------------------------------------------------

  /** An order is about to be saved: look for unpublished events in SWEEP_MS, in case nobody publishes them. */
  async armSweep(tenant: TenantEnvelope): Promise<void> {
    const envelope = tenantEnvelopeSchema.parse(tenant);
    if (!this.isCompany(envelope.orgId)) return;
    const now = Date.now();
    // A sweep already on its way keeps its time, so a busy company's sweep
    // isn't pushed back for ever. armed_at makes it run once more for us.
    this.ctx.storage.sql.exec(
      `INSERT INTO sweep (only_row, due_at, armed_at, tenant) VALUES (1, ?, ?, ?)
       ON CONFLICT (only_row) DO UPDATE SET armed_at = excluded.armed_at, tenant = excluded.tenant`,
      now + SWEEP_MS,
      now,
      JSON.stringify(envelope),
    );
    await this.setNextAlarm();
  }

  override async alarm(): Promise<void> {
    this.cleanUp();
    const sql = this.ctx.storage.sql;
    const sweep = sql.exec<{ due_at: number; failures: number; tenant: string }>("SELECT due_at, failures, tenant FROM sweep").toArray()[0];
    if (sweep && sweep.due_at <= Date.now()) {
      const tenant = tenantEnvelopeSchema.parse(JSON.parse(sweep.tenant));
      try {
        // As the system: it only finds out whether something is waiting, and says so to the queue.
        if ((await readUnpublished(await serviceContext(tenant), 1)).length > 0) {
          await sendPublish(tenant);
          console.log(JSON.stringify({ event: "events_sweep_published", orgId: tenant.orgId, requestId: tenant.requestId, actor: "system" }));
        }
        // Done, unless an order was armed after this sweep was due to cover it.
        const now = Date.now();
        sql.exec("DELETE FROM sweep WHERE armed_at + ? <= ?", SWEEP_MS, now);
        sql.exec("UPDATE sweep SET due_at = armed_at + ?, failures = 0", SWEEP_MS);
      } catch (error) {
        // Neon or the queue is down: try again later, waiting longer each time, up to an hour.
        const wait = Math.min(SWEEP_MS * 2 ** sweep.failures, 60 * MINUTE);
        sql.exec("UPDATE sweep SET due_at = ?, failures = failures + 1", Date.now() + wait);
        console.error(JSON.stringify({ event: "events_sweep_failed", orgId: tenant.orgId, retryInMs: wait, ...safeErrorSummary(error) }));
      }
    }
    await this.setNextAlarm();
  }
}

const secretsOf = (sub: SubscriptionRow) => (sub.old_secret && (sub.old_secret_until ?? 0) > Date.now() ? [sub.secret, sub.old_secret] : [sub.secret]);
