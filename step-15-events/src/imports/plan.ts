import { z } from "zod";
import { futureDateProblem } from "../sales/save-order";
import { tenantEnvelopeSchema } from "../tenant/keys";
import { isoDate } from "../tools/inputs";
import { customerInput, lineInput, orderNumberInput } from "../tools/create-order";
import { parseCsv } from "./csv";

/**
 * Turning CSV text into an import plan (step 12, QUEUES.md): the items (one
 * order each), the items that already failed, and the queue messages.
 * Pure functions, so they are tested without a database or a queue.
 */

/** The columns, in this order (case and spaces around them ignored). */
export const CSV_HEADER = ["order_number", "order_date", "customer", "product", "quantity"] as const;

export const IMPORT_LIMITS = {
  /** Characters of CSV text: it passes through the model's context. */
  maxChars: 100_000,
  /** Data lines, not counting the header or blank lines. */
  maxLines: 2_000,
  /** Orders in one import. */
  maxItems: 500,
  /** Lines in one order, the same as create_order. */
  maxLinesPerOrder: 50,
  /** Orders in one queue message. */
  itemsPerBatch: 50,
  /** Bytes of JSON in one message: under the 128 KB message limit, with room to spare. */
  maxMessageBytes: 100_000,
  /** Bytes in one sendBatch call (the limit is 256 KB), and at most 100 messages. */
  maxSendBytes: 200_000,
  maxSendMessages: 100,
} as const;

/** One order as it travels in a queue message. */
export const importItemSchema = z.strictObject({
  /** The order's number in the import, 1 to N: with the import ID, the idempotency key. */
  item: z.number().int().min(1).max(IMPORT_LIMITS.maxItems),
  /** Its CSV lines, for messages: "14-15" or "3, 9". */
  csv_lines: z.string().min(1).max(40),
  order_number: orderNumberInput,
  order_date: isoDate.optional(),
  customer: customerInput,
  lines: z.array(lineInput).min(1).max(IMPORT_LIMITS.maxLinesPerOrder),
});
export type ImportItem = z.infer<typeof importItemSchema>;

/** A queue message: up to 50 orders of one import, in the tenant envelope (step 7). */
export const importBatchSchema = z.strictObject({
  /** The message format's version, so a later change can be told apart. */
  v: z.literal(1),
  tenant: tenantEnvelopeSchema,
  importId: z.uuid(),
  /** Which batch of the import, 1 to N, for logs. */
  batch: z.number().int().min(1),
  items: z.array(importItemSchema).min(1).max(IMPORT_LIMITS.itemsPerBatch),
});
export type ImportBatch = z.infer<typeof importBatchSchema>;

/** An item that failed before it was queued, recorded straight away. */
export interface FailedItem {
  item: number;
  csv_lines: string;
  order_number: string;
  reason: string;
}

export interface ImportPlan {
  items: ImportItem[];
  failed: FailedItem[];
  totalItems: number;
  totalLines: number;
}

export type PlanResult = { ok: true; plan: ImportPlan } | { ok: false; problem: string };

/** "3, 4, 5, 9" -> "3-5, 9", shortened to fit the 40-character column. */
export function lineList(lines: number[]): string {
  const parts: string[] = [];
  for (let i = 0; i < lines.length; ) {
    let j = i;
    while (j + 1 < lines.length && lines[j + 1] === (lines[j] as number) + 1) j++;
    parts.push(i === j ? `${lines[i]}` : `${lines[i]}-${lines[j]}`);
    i = j + 1;
  }
  let text = parts.join(", ");
  if (text.length > 40) text = `${text.slice(0, 36).replace(/,[^,]*$/, "")}, ...`;
  return text;
}

const firstIssue = (error: z.ZodError) => {
  const issue = error.issues[0];
  return issue ? issue.message : "invalid value";
};

/**
 * Checks the CSV and groups its lines into orders. A problem with the file as
 * a whole (the header, the size, a broken line) refuses the import. A problem
 * with one order fails only that order, with a reason the user can act on.
 */
export function planImport(csv: string): PlanResult {
  if (csv.length > IMPORT_LIMITS.maxChars) {
    return { ok: false, problem: `The CSV is ${csv.length} characters; the limit is ${IMPORT_LIMITS.maxChars}. Split it into smaller imports.` };
  }
  const parsed = parseCsv(csv);
  if (!parsed.ok) return { ok: false, problem: parsed.problem };
  const [header, ...rows] = parsed.rows;
  const expected = CSV_HEADER.join(",");
  if (!header || header.fields.map((f) => f.trim().toLowerCase()).join(",") !== expected) {
    return { ok: false, problem: `The first line must be the header: ${expected} (in this order). Nothing was imported.` };
  }
  if (rows.length === 0) return { ok: false, problem: "The CSV has a header but no order lines. Nothing was imported." };
  if (rows.length > IMPORT_LIMITS.maxLines) {
    return { ok: false, problem: `The CSV has ${rows.length} order lines; the limit is ${IMPORT_LIMITS.maxLines}. Split it into smaller imports.` };
  }
  const broken = rows.filter((r) => r.fields.length !== CSV_HEADER.length);
  if (broken.length > 0) {
    const where = broken.slice(0, 5).map((r) => `line ${r.line} has ${r.fields.length}`).join(", ");
    return {
      ok: false,
      problem: `Every line needs exactly ${CSV_HEADER.length} fields (${expected}); ${where}. Put a field that contains a comma in double quotes. Nothing was imported.`,
    };
  }
  const noNumber = rows.find((r) => (r.fields[0] ?? "").trim() === "");
  if (noNumber) return { ok: false, problem: `Line ${noNumber.line} has no order_number, so it can't be matched to an order. Nothing was imported.` };

  // Group lines into orders, in the order each number first appears.
  const groups = new Map<string, typeof rows>();
  for (const row of rows) {
    const key = (row.fields[0] as string).trim();
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  if (groups.size > IMPORT_LIMITS.maxItems) {
    return { ok: false, problem: `The CSV has ${groups.size} orders; the limit is ${IMPORT_LIMITS.maxItems}. Split it into smaller imports.` };
  }

  const items: ImportItem[] = [];
  const failed: FailedItem[] = [];
  let item = 0;
  for (const [orderNumber, group] of groups) {
    item++;
    const csvLines = lineList(group.map((r) => r.line));
    const fail = (reason: string) => failed.push({ item, csv_lines: csvLines, order_number: orderNumber.slice(0, 40), reason });

    const [first] = group as [(typeof rows)[number], ...typeof rows];
    const date = (first.fields[1] ?? "").trim();
    const customer = (first.fields[2] ?? "").trim();
    if (group.some((r) => (r.fields[1] ?? "").trim() !== date || (r.fields[2] ?? "").trim() !== customer)) {
      fail("Its lines give different customers or dates. Every line of one order needs the same customer and order_date.");
      continue;
    }
    if (group.length > IMPORT_LIMITS.maxLinesPerOrder) {
      fail(`It has ${group.length} lines; an order can have at most ${IMPORT_LIMITS.maxLinesPerOrder}.`);
      continue;
    }
    const lines: { product: string; quantity: number }[] = [];
    let lineProblem: string | null = null;
    for (const r of group) {
      const quantity = (r.fields[4] ?? "").trim();
      if (!/^\d{1,6}$/.test(quantity)) {
        lineProblem = `line ${r.line}: quantity "${quantity.slice(0, 20)}" must be a whole number from 1 to 100000.`;
        break;
      }
      lines.push({ product: (r.fields[3] ?? "").trim(), quantity: Number(quantity) });
    }
    if (lineProblem) {
      fail(lineProblem);
      continue;
    }
    if (new Set(lines.map((l) => l.product.toLowerCase())).size !== lines.length) {
      fail("The same product appears on two lines. Add the quantities together into one line.");
      continue;
    }
    const candidate = importItemSchema.safeParse({
      item,
      csv_lines: csvLines,
      order_number: orderNumber,
      ...(date !== "" && { order_date: date }),
      customer,
      lines,
    });
    if (!candidate.success) {
      fail(firstIssue(candidate.error));
      continue;
    }
    const future = candidate.data.order_date ? futureDateProblem(candidate.data.order_date) : null;
    if (future) {
      fail(future);
      continue;
    }
    items.push(candidate.data);
  }
  return { ok: true, plan: { items, failed, totalItems: groups.size, totalLines: rows.length } };
}

const jsonBytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

/**
 * The queue messages for an import: up to 50 orders each, and never more than
 * maxMessageBytes, so one large order can't push a message past the limit.
 * An order is never split across messages.
 */
export function batchMessages(tenant: ImportBatch["tenant"], importId: string, items: ImportItem[]): ImportBatch[] {
  const batches: ImportBatch[] = [];
  let current: ImportItem[] = [];
  let bytes = 0;
  const flush = () => {
    if (current.length === 0) return;
    batches.push({ v: 1, tenant, importId, batch: batches.length + 1, items: current });
    current = [];
    bytes = 0;
  };
  for (const item of items) {
    const size = jsonBytes(item);
    if (current.length >= IMPORT_LIMITS.itemsPerBatch || bytes + size > IMPORT_LIMITS.maxMessageBytes) flush();
    current.push(item);
    bytes += size;
  }
  flush();
  return batches;
}

/** Groups messages into sendBatch calls that stay under 100 messages and maxSendBytes. */
export function sendGroups(messages: ImportBatch[]): ImportBatch[][] {
  const groups: ImportBatch[][] = [];
  let current: ImportBatch[] = [];
  let bytes = 0;
  for (const message of messages) {
    const size = jsonBytes(message);
    if (current.length > 0 && (current.length >= IMPORT_LIMITS.maxSendMessages || bytes + size > IMPORT_LIMITS.maxSendBytes)) {
      groups.push(current);
      current = [];
      bytes = 0;
    }
    current.push(message);
    bytes += size;
  }
  if (current.length > 0) groups.push(current);
  return groups;
}
