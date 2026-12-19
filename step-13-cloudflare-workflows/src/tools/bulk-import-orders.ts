import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/tenant";
import { batchMessages, CSV_HEADER, type FailedItem, IMPORT_LIMITS, planImport } from "../imports/plan";
import { sendImportBatches } from "../imports/queue";
import { recordFailedItems, recordImport } from "../sales/imports";
import { getTenant } from "../tenant/context";
import { tenantEnvelope } from "../tenant/keys";
import { adminOnly, safeErrorSummary, toolError, withStorage } from "./errors";
import { withWriteLimit } from "./write-limit";

const inputSchema = z.strictObject({
  csv: z
    .string()
    .min(1, "csv can't be empty.")
    .max(IMPORT_LIMITS.maxChars, `csv can be at most ${IMPORT_LIMITS.maxChars} characters. Split the file into smaller imports.`)
    .describe(
      `The CSV text, starting with the header line ${CSV_HEADER.join(",")}. One line per order line; lines with the same ` +
        "order_number form one order and must share its customer and order_date. order_date is YYYY-MM-DD or empty for today. " +
        "Quote a field that contains a comma.",
    ),
});

const outputSchema = z.object({
  import_id: z.uuid(),
  status: z.literal("queued"),
  items: z.number().int().describe("Orders found in the CSV."),
  lines: z.number().int().describe("Order lines found in the CSV."),
  queued: z.number().int().describe("Orders sent to the queue, to be saved in the background."),
  failed_now: z.number().int().describe("Orders that failed the CSV checks and will not be saved; get_import_status lists why."),
  batches: z.number().int(),
});

/**
 * bulk_import_orders (step 12): the PRODUCER of the order-imports queue.
 *
 * It does only the quick part inside the tool call: check the CSV, record the
 * import, queue the orders, answer with the import ID. The queue consumer
 * (src/index.ts, prompt 5) saves the orders later, and get_import_status
 * reports progress. A tool call that saved 500 orders itself could time out
 * and leave the user not knowing what was saved.
 *
 * Admins only (QUEUES.md, decision 1): one call can create hundreds of orders.
 * The consumer re-checks the role before each batch, so a demotion stops a
 * running import too.
 */
export function registerBulkImportOrders(server: McpServer): void {
  server.registerTool(
    "bulk_import_orders",
    {
      title: "Bulk import orders from CSV",
      description:
        "Import many sales orders at once from CSV text into the signed-in user's company. Admins only. It checks the CSV, " +
        "queues the orders and returns an import_id straight away; the orders are saved in the background a few seconds " +
        `later. Limits: ${IMPORT_LIMITS.maxItems} orders, ${IMPORT_LIMITS.maxLines} lines, ${IMPORT_LIMITS.maxChars} characters. ` +
        "Prices aren't imported: each line gets the product's current list price, as with create_order. Customer and product " +
        "names must match exactly. An order that fails (an unknown name, a used order number) fails alone, with a reason. " +
        "Pass the CSV exactly as the user gave it: don't fix, drop, reorder or rewrite rows first, because this tool checks every row " +
        "itself and reports each bad one with its line number in the user's file. " +
        "Confirm with the user before calling, because it creates real orders. Then call get_import_status with the import_id " +
        "to report progress; don't call this tool again for the same CSV, which would start a second import.",
      inputSchema,
      outputSchema,
      // It writes, so not read-only. It only adds orders and never changes or
      // deletes one, so not destructive. A second call starts a second import
      // (whose orders then fail as already used), so not idempotent.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    withWriteLimit(async ({ csv }, ctx) => {
      const tenant = getTenant(ctx);
      const forbidden = adminOnly(tenant.role, "bulk_import_orders", "Ask one of your company's admins to run the import, or add the orders one by one with create_order.");
      if (forbidden) return forbidden;

      const planned = planImport(csv);
      if (!planned.ok) return toolError(planned.problem);
      const { plan } = planned;

      const importId = crypto.randomUUID();
      const messages = batchMessages(tenantEnvelope(tenant), importId, plan.items);

      // 1. Record the import (and the orders that already failed) first, so
      //    every message the consumer receives belongs to a known import.
      const recorded = await withStorage("record the import", () =>
        forTenant(ctx, (db, { orgId }) =>
          recordImport(
            db,
            orgId,
            { importId, startedBy: tenant.userId, totalItems: plan.totalItems, totalLines: plan.totalLines, batches: messages.length },
            plan.failed,
          ),
        ),
      );
      if (!recorded.ok) return recorded.error;

      // 2. Queue the orders. A send that fails part-way leaves the sent
      //    batches to run; the unsent orders are marked failed, so the import
      //    still finishes and its status says what to import again.
      const { sent, error } = await sendImportBatches(messages);
      if (error !== undefined) {
        console.error(JSON.stringify({ event: "import_queue_failed", orgId: tenant.orgId, importId, requestId: tenant.requestId, sent, ...safeErrorSummary(error) }));
        const unsent: FailedItem[] = messages.slice(sent).flatMap((m) =>
          m.items.map((i) => ({
            item: i.item,
            csv_lines: i.csv_lines,
            order_number: i.order_number,
            reason: "It could not be queued (a temporary problem). Import this order again.",
          })),
        );
        const marked = await withStorage("record the orders that could not be queued", () =>
          forTenant(ctx, (db, { orgId }) => recordFailedItems(db, orgId, importId, unsent)),
        );
        const queuedItems = messages.slice(0, sent).reduce((n, m) => n + m.items.length, 0);
        return toolError(
          `Import ${importId}: only ${queuedItems} of ${plan.items.length} orders could be queued, because the queue failed just now. ` +
            (marked.ok
              ? "The rest are marked failed; get_import_status lists them, so they can be imported again."
              : "Check get_import_status before importing anything again, so no order is entered twice."),
        );
      }

      console.log(JSON.stringify({ event: "import_queued", orgId: tenant.orgId, importId, requestId: tenant.requestId, items: plan.totalItems, batches: messages.length }));
      const result = {
        import_id: importId,
        status: "queued" as const,
        items: plan.totalItems,
        lines: plan.totalLines,
        queued: plan.items.length,
        failed_now: plan.failed.length,
        batches: messages.length,
      };
      const failedText = plan.failed.length > 0 ? ` ${plan.failed.length} failed the CSV checks and won't be saved.` : "";
      return {
        content: [
          {
            type: "text",
            text:
              `Import ${importId} started: ${result.items} orders (${result.lines} lines). ${result.queued} queued in ` +
              `${result.batches} batch(es) to be saved in the background.${failedText} Check progress with get_import_status.`,
          },
        ],
        structuredContent: result,
      };
    }),
  );
}
