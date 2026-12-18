import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/tenant";
import { findCustomer, findOrder, findProducts, futureDateProblem, orderText, saveOrder } from "../sales/save-order";
import type { Draft, Refused } from "../state/user-state";
import { userState } from "../state/user-state-stub";
import { getTenant } from "../tenant/context";
import { createdOrder, type CreatedOrder } from "../widgets/payloads";
import { customerInput, lineInput, orderNumberInput } from "./create-order";
import { type ToolErrorResult, toolError, withStorage } from "./errors";
import { isoDate } from "./inputs";
import { withWriteLimit } from "./write-limit";

/**
 * The draft order tools (step 11): a rep builds an order over several
 * messages, checks it, then saves it.
 *
 * The draft lives in the user's UserState Durable Object
 * (org:<orgId>:user:<userId>), never in the Worker's memory and never in
 * Neon. Any copy of the Worker, and any chat in Claude or ChatGPT, sees the
 * same draft. submit_draft saves it to Neon with create_order's own logic
 * (saveOrder) and clears the draft only after the order is saved.
 */

// ---- Shapes the tools return --------------------------------------------

const draftLine = z.object({
  product: z.string(),
  quantity: z.number(),
  unit_price: z.number().nullable().describe("Today's list price in PKR (view_draft only); the order is priced when it's submitted."),
  line_total: z.number().nullable(),
});

const draftOutput = z.object({
  customer: z.string().nullable(),
  order_date: z.string().nullable().describe("Null means today, at submit time."),
  lines: z.array(draftLine),
  estimated_total: z.number().nullable().describe("PKR at today's list prices (view_draft only)."),
  ready_to_submit: z.boolean().describe("True when the draft has a customer and at least one line."),
  last_changed: z.string().nullable().describe("When the draft last changed (ISO time), or null if it's empty."),
});
type DraftOutput = z.infer<typeof draftOutput>;

// ---- Helpers --------------------------------------------------------------

/** The object returned REFUSED: a bug sent us to someone else's object. Say so plainly; leak nothing. */
const refusedError = (r: Refused): ToolErrorResult => toolError(`${r.refused} Nothing was read or changed. Try again; if it keeps happening, tell the user.`);

/** The signed-in user's object and owner, from the verified tenant (never from tool input). */
const myState = (ctx: Pick<ServerContext, "http">) => userState(getTenant(ctx));

/** The draft as the tools return it. Prices are filled in by view_draft only. */
function toOutput(draft: Draft, prices?: Map<string, number>): DraftOutput {
  const lines = draft.lines.map((l) => {
    const unit = prices?.get(l.product.toLowerCase()) ?? null;
    return { product: l.product, quantity: l.quantity, unit_price: unit, line_total: unit === null ? null : Math.round(unit * l.quantity * 100) / 100 };
  });
  const priced = prices && lines.every((l) => l.line_total !== null);
  return {
    customer: draft.customer,
    order_date: draft.order_date,
    lines,
    estimated_total: priced ? Math.round(lines.reduce((sum, l) => sum + (l.line_total ?? 0), 0) * 100) / 100 : null,
    ready_to_submit: draft.customer !== null && draft.lines.length > 0,
    last_changed: draft.updated_at === null ? null : new Date(draft.updated_at).toISOString(),
  };
}

/** The draft as text for the model. */
function draftText(d: DraftOutput): string {
  if (d.lines.length === 0 && d.customer === null) return "The draft is empty.";
  const lines = d.lines.map((l) => `- ${l.quantity} x ${l.product}${l.unit_price === null ? "" : ` at PKR ${l.unit_price} = PKR ${l.line_total}`}`);
  const missing = d.customer === null ? "\nNo customer yet: add one with add_to_draft before submitting." : "";
  return (
    `Draft for ${d.customer ?? "(no customer yet)"}, date ${d.order_date ?? "today"}, ${d.lines.length} product(s):\n` +
    (lines.length ? lines.join("\n") : "(no lines yet)") +
    (d.estimated_total === null ? "" : `\nEstimated total at today's prices: PKR ${d.estimated_total}`) +
    missing
  );
}

/** True when a saved order is exactly what this draft would have saved. */
function sameOrder(order: CreatedOrder, draft: Draft): boolean {
  if (order.customer.toLowerCase() !== (draft.customer ?? "").toLowerCase()) return false;
  if (draft.order_date !== null && order.order_date !== draft.order_date) return false;
  const want = new Map(draft.lines.map((l) => [l.product.toLowerCase(), l.quantity]));
  return order.lines.length === want.size && order.lines.every((l) => want.get(l.product.toLowerCase()) === l.quantity);
}

// ---- The tools ------------------------------------------------------------

const addInput = z
  .strictObject({
    customer: customerInput.optional().describe("The customer's exact name or email, e.g. 'Lahore Mart'. Replaces the draft's customer."),
    order_date: isoDate.optional().describe("The order's date, e.g. 2026-12-09. Leave out for the day it's submitted."),
    lines: z
      .array(lineInput)
      .max(50, "Add at most 50 lines at a time.")
      .default([])
      .describe("Products and quantities to add. A product already in the draft gets the quantity added to it."),
  })
  .refine((a) => a.customer !== undefined || a.order_date !== undefined || a.lines.length > 0, "Give at least a customer, an order_date or one line.");

export function registerDraftTools(server: McpServer): void {
  server.registerTool(
    "add_to_draft",
    {
      title: "Add to the draft order",
      description:
        "Add products, a customer or a date to the signed-in user's draft order, which is kept between messages and chats until it's " +
        "submitted or cleared. Use it when the user builds an order bit by bit (\"add 10 sugar\", \"also 5 oil\", \"it's for Lahore Mart\"). " +
        "A product already in the draft gets the quantity added. Names must match the company's customers and products exactly; an " +
        "unknown name is refused and the draft is unchanged. Nothing is saved as an order until submit_draft.",
      inputSchema: addInput,
      outputSchema: draftOutput,
      // It changes the draft, so not read-only. It only adds, never removes,
      // so not destructive. The same call twice adds the quantity twice, so
      // not idempotent. It touches only this server's own data.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    withWriteLimit(async ({ customer, order_date, lines }, ctx) => {
      if (order_date) {
        const future = futureDateProblem(order_date);
        if (future) return toolError(future);
      }

      // Check the names against the company's own customers and products,
      // and keep the company's spelling, so the draft can always be submitted.
      const checked = await withStorage("check the customer and products", () =>
        forTenant(ctx, async (db, { orgId }) => {
          let customerName: string | undefined;
          if (customer !== undefined) {
            const found = await findCustomer(db, orgId, customer);
            if (!found.ok) return found;
            customerName = found.customer.name;
          }
          const products = lines.length ? await findProducts(db, orgId, lines.map((l) => l.product)) : { ok: true as const, byName: new Map() };
          if (!products.ok) return products;
          const named = lines.map((l) => ({ product: products.byName.get(l.product.toLowerCase())!.name as string, quantity: l.quantity }));
          return { ok: true as const, customer: customerName, lines: named };
        }),
      );
      if (!checked.ok) return checked.error;
      if (!checked.value.ok) return checked.value.error;

      const { stub, owner } = myState(ctx);
      const draft = await stub.addToDraft(owner, { customer: checked.value.customer, order_date, lines: checked.value.lines });
      if ("refused" in draft) return refusedError(draft);
      if ("problem" in draft) return toolError(draft.problem);

      const out = toOutput(draft);
      return { content: [{ type: "text", text: `Updated the draft. ${draftText(out)}\nUse view_draft for prices, submit_draft to save it.` }], structuredContent: out };
    }),
  );

  server.registerTool(
    "view_draft",
    {
      title: "View the draft order",
      description:
        "Show the signed-in user's draft order: customer, date, lines, and today's list prices with an estimated total. Use it before " +
        "submit_draft so the user can check the order, or when they ask what's in their draft. Changes nothing.",
      inputSchema: z.strictObject({}),
      outputSchema: draftOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (_args, ctx) => {
      const { stub, owner } = myState(ctx);
      const draft = await stub.getDraft(owner);
      if ("refused" in draft) return refusedError(draft);

      // Today's list prices for the estimate. The real prices are set when
      // the order is saved, as with create_order.
      let prices: Map<string, number> | undefined;
      if (draft.lines.length) {
        const priced = await withStorage("read today's prices", () =>
          forTenant(ctx, async (db, { orgId }) => findProducts(db, orgId, draft.lines.map((l) => l.product))),
        );
        if (priced.ok && priced.value.ok) prices = new Map([...priced.value.byName].map(([k, p]) => [k, Number(p.list_price)]));
      }
      const out = toOutput(draft, prices);
      return { content: [{ type: "text", text: draftText(out) }], structuredContent: out };
    },
  );

  server.registerTool(
    "clear_draft",
    {
      title: "Clear the draft order",
      description:
        "Throw away the signed-in user's whole draft order (customer, date and every line). It can't be undone, so use it only when " +
        "the user asks to start over or cancel the draft. Saved orders are never affected.",
      inputSchema: z.strictObject({}),
      outputSchema: z.object({ cleared_lines: z.number() }),
      // It deletes the draft, so destructive. Clearing an empty draft changes
      // nothing more, so idempotent.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    withWriteLimit(async (_args, ctx) => {
      const { stub, owner } = myState(ctx);
      const result = await stub.clearDraft(owner);
      if ("refused" in result) return refusedError(result);
      const text = result.cleared ? `Cleared the draft (${result.cleared} line(s)).` : "The draft was already empty.";
      return { content: [{ type: "text", text }], structuredContent: { cleared_lines: result.cleared } };
    }),
  );

  server.registerTool(
    "submit_draft",
    {
      title: "Submit the draft order",
      description:
        "Save the signed-in user's draft order as a real order under a new order number, priced at the products' current list prices, " +
        "then clear the draft. Show the draft with view_draft and get the user's confirmation and the order number first, because this " +
        "creates a real record. If the draft has no customer or no lines it is refused and nothing is saved. If a submit failed part way, " +
        "calling it again with the same order number is safe: it never makes a second order.",
      inputSchema: z.strictObject({
        order_number: orderNumberInput.describe("The new order's number, e.g. WEB-1001. It must not be used yet in this company."),
      }),
      outputSchema: createdOrder,
      // It writes an order, so not read-only; it adds a record and the draft
      // it clears has become that order, so not destructive. Repeating it
      // with the same order number never makes a second order, so idempotent.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    withWriteLimit(async ({ order_number }, ctx) => {
      const { stub, owner } = myState(ctx);

      // 1. Mark the draft as being saved under this number, and read it.
      const start = await stub.beginSubmit(owner, order_number);
      if ("refused" in start) return refusedError(start);
      const { draft, previousSubmitting } = start;
      if (draft.lines.length === 0) return toolError("The draft has no lines, so nothing was saved. Add products with add_to_draft first.");
      if (draft.customer === null) return toolError("The draft has no customer, so nothing was saved. Add one with add_to_draft first.");

      // 2. Save it with create_order's own logic, in one Neon transaction.
      const saved = await saveOrder(ctx, {
        order_number,
        customer: draft.customer,
        order_date: draft.order_date ?? undefined,
        lines: draft.lines,
      });

      let order: CreatedOrder;
      let verb = "Created";
      if (saved.ok) {
        order = saved.order;
      } else if (saved.duplicate && previousSubmitting === order_number) {
        // 2b. A retry: an earlier submit of this draft under this number may
        // have saved the order and failed before clearing the draft. If the
        // saved order is exactly this draft, it's ours: finish the job.
        const existing = await withStorage("check the saved order", () => findOrder(ctx, order_number));
        if (!existing.ok) return existing.error;
        if (!existing.value || !sameOrder(existing.value, draft)) return saved.error;
        order = existing.value;
        verb = "Already saved";
      } else {
        // Nothing was saved; the draft is kept so the user can fix it.
        return saved.error;
      }

      // 3. Only now, with the order saved, clear the draft.
      const finished = await stub.finishSubmit(owner, order_number);
      const note =
        "refused" in finished || !finished.cleared
          ? "\nThe draft was changed while saving, so it was kept: check it with view_draft."
          : "\nThe draft is now empty.";
      return { content: [{ type: "text", text: orderText(verb, order) + note }], structuredContent: order };
    }),
  );
}
