import { DurableObject } from "cloudflare:workers";
import { z } from "zod";
import { idSchema } from "../tenant/context";

/**
 * Whose object this is: the verified company and user, passed in by the
 * Worker on every call (src/state/user-state-stub.ts), never by a tool's input.
 */
export const objectOwnerSchema = z.strictObject({ orgId: idSchema, userId: idSchema });
export type ObjectOwner = z.infer<typeof objectOwnerSchema>;

/** What owner() returns: the owner and when the object was first used. */
export type OwnerRecord = ObjectOwner & { createdAt: number };

/**
 * Returned instead of a result when the caller isn't this object's owner.
 * The object returns it rather than throwing, so the Worker decides how to
 * report it (a clear tool error), and an exception thrown inside the object
 * can't surface as an unhandled error. No IDs in the message: it may reach a
 * log the other user can see.
 */
export type Refused = { refused: string };
export const REFUSED: Refused = { refused: "This state belongs to a different company or user." };

/** Step 11, prompt 5: at most WRITE_LIMIT write-tool calls per user in any WRITE_WINDOW_MS. */
export const WRITE_LIMIT = 20;
export const WRITE_WINDOW_MS = 60_000;

/** What checkWriteLimit returns. retryAfterSeconds is 0 when the call is allowed. */
export interface WriteLimitResult {
  allowed: boolean;
  /** Calls left in the current minute, after this one. */
  remaining: number;
  /** When a refused call may try again: the moment the oldest counted call is a minute old. */
  retryAfterSeconds: number;
  retryAt: number | null;
}

/** Step 11, prompt 6: a draft nobody has changed for this long is cleared by the object's alarm. */
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

/** The same limits as create_order, so a draft that fits here can always be submitted. */
export const MAX_LINES = 50;
export const MAX_QUANTITY = 100_000;

/** A draft order, as the object stores it. Product and customer names are the company's own spelling. */
export interface Draft {
  customer: string | null;
  order_date: string | null;
  lines: { product: string; quantity: number }[];
  /** The order number submit_draft is saving, or null. */
  submitting: string | null;
  /** When the draft last changed (ms since 1970), or null for an empty draft. */
  updated_at: number | null;
}

/** What to add: the names were already checked against the company's customers and products. */
export interface DraftChange {
  customer?: string | undefined;
  order_date?: string | undefined;
  lines: { product: string; quantity: number }[];
}

/** A change the draft can't take (too many lines, too large a quantity). Nothing was changed. */
export type DraftProblem = { problem: string };

/** What beginSubmit returns: the draft, and the order number an earlier submit was saving, if any. */
export interface SubmitStart {
  draft: Draft;
  previousSubmitting: string | null;
}

/**
 * UserState (step 11): one Durable Object per signed-in user in a company,
 * named org:<orgId>:user:<userId> by tenantObjectName(). It will hold small
 * per-user state that has to be exact: a draft order built over several tool
 * calls and a write rate limit (prompts 4 and 5). Business records stay in Neon.
 *
 * Storage is the object's own SQLite database (exports.durableObject with
 * storage "sqlite" in cloudflare.config.ts). Nothing is kept in memory between
 * calls: the object can be evicted whenever it is idle.
 *
 * Every public method takes the caller's owner first and checks it against
 * the owner the object recorded on first use. The name already keeps users
 * apart, so this is a second, independent guard: if a bug ever built the
 * wrong name, the object returns REFUSED instead of serving another user's data.
 */
export class UserState extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Runs before the object handles any call, so the tables always exist.
    // SQLite calls are synchronous, so there is nothing to await here.
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS owner (
          only_row   INTEGER PRIMARY KEY CHECK (only_row = 1),
          org_id     TEXT NOT NULL,
          user_id    TEXT NOT NULL,
          created_at INTEGER NOT NULL
        )`);
      // Step 11, prompt 4: the draft order. One header row and its lines.
      // submitting is the order number submit_draft is saving, so a retry
      // after a failure can tell its own saved order from someone else's.
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS draft (
          only_row   INTEGER PRIMARY KEY CHECK (only_row = 1),
          customer   TEXT,
          order_date TEXT,
          submitting TEXT,
          updated_at INTEGER NOT NULL
        )`);
      // Step 11, prompt 5: one row per allowed write-tool call in the last
      // minute (a sliding window). Old rows are deleted as calls come in.
      ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS write_calls (at INTEGER NOT NULL)");
      // product_key is the name in lower case, so "sugar 1KG" and "Sugar 1kg" are one line.
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS draft_lines (
          product_key TEXT PRIMARY KEY,
          product     TEXT NOT NULL,
          quantity    INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND ${MAX_QUANTITY})
        )`);
    });
  }

  /**
   * Checks the caller against the recorded owner, recording it on first use.
   * The read and the insert run with no await between them, so two first
   * calls arriving together can't both record a different owner.
   */
  private checkOwner(caller: ObjectOwner): OwnerRecord | Refused {
    const owner = objectOwnerSchema.parse(caller);
    const row = this.ctx.storage.sql
      .exec<{ org_id: string; user_id: string; created_at: number }>("SELECT org_id, user_id, created_at FROM owner")
      .toArray()[0];
    if (!row) {
      const createdAt = Date.now();
      this.ctx.storage.sql.exec(
        "INSERT INTO owner (only_row, org_id, user_id, created_at) VALUES (1, ?, ?, ?)",
        owner.orgId,
        owner.userId,
        createdAt,
      );
      return { ...owner, createdAt };
    }
    if (row.org_id !== owner.orgId || row.user_id !== owner.userId) return REFUSED;
    return { orgId: row.org_id, userId: row.user_id, createdAt: row.created_at };
  }

  /** The object's owner and when it was first used (records the owner on first use). */
  async owner(caller: ObjectOwner): Promise<OwnerRecord | Refused> {
    return this.checkOwner(caller);
  }

  // ---- The write rate limit (step 11, prompt 5) ---------------------------

  /**
   * Counts one write-tool call, or refuses it if the user already made
   * WRITE_LIMIT in the last minute. A sliding window: at any moment, at most
   * 20 calls fall inside the past 60 seconds, so a burst at the end of one
   * minute and another at the start of the next can't add up to 40.
   *
   * Exact, because the object runs one call at a time and this method never
   * awaits: delete-old, count and insert happen as one step, so two calls
   * arriving together can't both take the last slot. Refused calls aren't
   * counted, so retrying too early doesn't push the wait further out.
   */
  async checkWriteLimit(caller: ObjectOwner): Promise<WriteLimitResult | Refused> {
    const owner = this.checkOwner(caller);
    if ("refused" in owner) return owner;
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    sql.exec("DELETE FROM write_calls WHERE at <= ?", now - WRITE_WINDOW_MS);
    const { n, oldest } = sql.exec<{ n: number; oldest: number | null }>("SELECT count(*) AS n, min(at) AS oldest FROM write_calls").one();
    if (n >= WRITE_LIMIT) {
      const retryAt = (oldest ?? now) + WRITE_WINDOW_MS;
      return { allowed: false, remaining: 0, retryAfterSeconds: Math.max(1, Math.ceil((retryAt - now) / 1000)), retryAt };
    }
    sql.exec("INSERT INTO write_calls (at) VALUES (?)", now);
    return { allowed: true, remaining: WRITE_LIMIT - n - 1, retryAfterSeconds: 0, retryAt: null };
  }

  // ---- The draft order (step 11, prompt 4) --------------------------------
  // Every method below runs its reads and writes with no await in between,
  // so each call is atomic: two add_to_draft calls arriving together are
  // applied one after the other, and neither loses the other's line.

  private readDraft(): Draft {
    const head = this.ctx.storage.sql
      .exec<{ customer: string | null; order_date: string | null; submitting: string | null; updated_at: number }>(
        "SELECT customer, order_date, submitting, updated_at FROM draft",
      )
      .toArray()[0];
    const lines = this.ctx.storage.sql
      .exec<{ product: string; quantity: number }>("SELECT product, quantity FROM draft_lines ORDER BY product")
      .toArray()
      .map((l) => ({ product: l.product, quantity: l.quantity }));
    return {
      customer: head?.customer ?? null,
      order_date: head?.order_date ?? null,
      lines,
      submitting: head?.submitting ?? null,
      updated_at: head?.updated_at ?? null,
    };
  }

  /** The caller's draft (empty if they have none). */
  async getDraft(caller: ObjectOwner): Promise<Draft | Refused> {
    const owner = this.checkOwner(caller);
    if ("refused" in owner) return owner;
    return this.readDraft();
  }

  /**
   * Adds lines to the draft (a product already there gets the quantities
   * added together) and sets the customer or date if given. Any change
   * forgets an unfinished submit: the draft is no longer what was being saved.
   */
  async addToDraft(caller: ObjectOwner, change: DraftChange): Promise<Draft | Refused | DraftProblem> {
    const owner = this.checkOwner(caller);
    if ("refused" in owner) return owner;
    const sql = this.ctx.storage.sql;

    // Check the whole change first, so a refused change leaves the draft as it was.
    const current = new Map(this.readDraft().lines.map((l) => [l.product.toLowerCase(), l.quantity]));
    const next = new Map(current);
    for (const line of change.lines) {
      const key = line.product.toLowerCase();
      next.set(key, (next.get(key) ?? 0) + line.quantity);
      if (next.get(key)! > MAX_QUANTITY) {
        return { problem: `That would make ${line.product} ${next.get(key)} units, over the limit of ${MAX_QUANTITY} for one line. Nothing was changed.` };
      }
    }
    if (next.size > MAX_LINES) {
      return { problem: `A draft can have at most ${MAX_LINES} products, and this would make ${next.size}. Nothing was changed.` };
    }

    const now = Date.now();
    sql.exec(
      `INSERT INTO draft (only_row, customer, order_date, submitting, updated_at) VALUES (1, ?, ?, NULL, ?)
       ON CONFLICT (only_row) DO UPDATE SET
         customer   = COALESCE(excluded.customer, draft.customer),
         order_date = COALESCE(excluded.order_date, draft.order_date),
         submitting = NULL,
         updated_at = excluded.updated_at`,
      change.customer ?? null,
      change.order_date ?? null,
      now,
    );
    for (const line of change.lines) {
      sql.exec(
        `INSERT INTO draft_lines (product_key, product, quantity) VALUES (?, ?, ?)
         ON CONFLICT (product_key) DO UPDATE SET quantity = draft_lines.quantity + excluded.quantity`,
        line.product.toLowerCase(),
        line.product,
        line.quantity,
      );
    }
    // Wake up in 24 hours to clear the draft if nobody touches it again.
    // Each change moves the alarm later (an object has one alarm; setting it
    // replaces the old one). Awaited only after the writes above, so the
    // change itself stays one uninterrupted step.
    await this.ctx.storage.setAlarm(now + DRAFT_TTL_MS);
    return this.readDraft();
  }

  /** Empties the draft. Returns how many lines it had. */
  async clearDraft(caller: ObjectOwner): Promise<{ cleared: number } | Refused> {
    const owner = this.checkOwner(caller);
    if ("refused" in owner) return owner;
    const cleared = this.readDraft().lines.length;
    await this.deleteDraft();
    return { cleared };
  }

  /**
   * Marks the draft as being saved under this order number and returns it.
   * The Worker then saves the order in Neon and calls finishSubmit. If it
   * fails in between, the mark stays, so the retry can recognise its own order.
   */
  async beginSubmit(caller: ObjectOwner, orderNumber: string): Promise<SubmitStart | Refused> {
    const owner = this.checkOwner(caller);
    if ("refused" in owner) return owner;
    const draft = this.readDraft();
    if (draft.updated_at !== null) this.ctx.storage.sql.exec("UPDATE draft SET submitting = ?", orderNumber);
    return { draft: { ...draft, submitting: orderNumber }, previousSubmitting: draft.submitting };
  }

  /**
   * Clears the draft once its order is saved, but only if it is still the
   * draft that was submitted under this number. If the user changed it in
   * the meantime (which forgets the mark), the newer draft is kept.
   */
  async finishSubmit(caller: ObjectOwner, orderNumber: string): Promise<{ cleared: boolean } | Refused> {
    const owner = this.checkOwner(caller);
    if ("refused" in owner) return owner;
    if (this.readDraft().submitting !== orderNumber) return { cleared: false };
    await this.deleteDraft();
    return { cleared: true };
  }

  /** Deletes the draft and its alarm: with no draft there is nothing to wake up for. */
  private async deleteDraft(): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM draft_lines");
    this.ctx.storage.sql.exec("DELETE FROM draft");
    await this.ctx.storage.deleteAlarm();
  }

  // ---- The alarm (step 11, prompt 6) ---------------------------------------

  /**
   * Called by Cloudflare when the alarm time comes, even if no request has
   * arrived for a day: the runtime starts the object (constructor first),
   * then runs this. No caller and no owner check: the object only tidies its
   * own storage.
   *
   * Alarms run at least once and are retried if this throws, so it must be
   * safe to run twice or early. It clears the draft only if it really hasn't
   * changed for 24 hours; otherwise it sets the alarm for the right time.
   */
  async alarm(): Promise<void> {
    const { updated_at } = this.readDraft();
    if (updated_at === null) return; // no draft: nothing to do, and no new alarm
    const dueAt = updated_at + DRAFT_TTL_MS;
    if (Date.now() >= dueAt) {
      await this.deleteDraft();
      console.log(JSON.stringify({ event: "draft_expired", object: this.ctx.id.toString() }));
    } else {
      await this.ctx.storage.setAlarm(dueAt);
    }
  }
}
