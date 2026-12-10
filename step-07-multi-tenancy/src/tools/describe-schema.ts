import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/tenant";
import { withStorage } from "./errors";

/** The tables the model may ask about, by the name it uses. Nothing else is described. */
const TABLES = {
  customers: "public.customers",
  categories: "public.categories",
  products: "public.products",
  orders: "public.orders",
  order_items: "public.order_items",
  flat_sales: "staging.flat_sales",
} as const;
const TABLE_NAMES = Object.keys(TABLES) as [keyof typeof TABLES, ...(keyof typeof TABLES)[]];

const KIND = { p: "primary key", f: "foreign key", u: "unique", c: "check" } as const;

/**
 * describe_schema: the shape of the sales database, read live from Postgres's
 * own catalog, so it can never drift from what the migrations created. It
 * shows structure only, no rows, so it's the same for every company.
 */
export function registerDescribeSchema(server: McpServer): void {
  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Describe how the company's sales data is organised: each table, what one row means, its columns and types, and its keys and rules " +
        "(primary keys, foreign keys between tables, unique and check constraints). Every table is owned by a company (org_id), and every key includes it. " +
        "Use it when the user asks what data exists, how tables relate, or why the design is the way it is (for example why order_items keeps its own unit_price). " +
        "Leave out table to describe them all, or name one. It returns no sales figures: use answer_business_question for those.",
      inputSchema: z.strictObject({
        table: z
          .enum(TABLE_NAMES, { error: `table must be one of: ${TABLE_NAMES.join(", ")}.` })
          .optional()
          .describe("One table to describe. Leave out for all of them."),
      }),
      outputSchema: z.object({
        tables: z.array(
          z.object({
            name: z.string(),
            description: z.string().nullable(),
            columns: z.array(z.object({ name: z.string(), type: z.string(), required: z.boolean() })),
            constraints: z.array(z.object({ kind: z.string(), name: z.string(), definition: z.string() })),
          }),
        ),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ table }, ctx) => {
      const wanted = table ? [TABLES[table]] : Object.values(TABLES);

      const result = await withStorage("read the schema", () =>
        // Only the catalog is read here, no company's rows, but every tool goes
        // through forTenant so no tool needs a second way into the database.
        forTenant(ctx, async (db) => {
          const columns = await db.query<{ table: string; name: string; type: string; required: boolean }>(
            `SELECT a.attrelid::regclass::text AS table, a.attname AS name,
                    format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS required
             FROM pg_attribute a
             WHERE a.attrelid = ANY($1::regclass[]) AND a.attnum > 0 AND NOT a.attisdropped
             ORDER BY a.attrelid, a.attnum`,
            [wanted],
          );
          const constraints = await db.query<{ table: string; kind: keyof typeof KIND; name: string; definition: string }>(
            `SELECT conrelid::regclass::text AS table, contype AS kind, conname AS name, pg_get_constraintdef(oid) AS definition
             FROM pg_constraint
             WHERE conrelid = ANY($1::regclass[]) AND contype IN ('p', 'f', 'u', 'c')
             ORDER BY conrelid, contype DESC, conname`,
            [wanted],
          );
          const comments = await db.query<{ table: string; description: string | null }>(
            `SELECT c.oid::regclass::text AS table, obj_description(c.oid, 'pg_class') AS description
             FROM pg_class c WHERE c.oid = ANY($1::regclass[])`,
            [wanted],
          );
          return { columns: columns.rows, constraints: constraints.rows, comments: comments.rows };
        }, { readOnly: true }),
      );
      if (!result.ok) return result.error;
      const { columns, constraints, comments } = result.value;

      // regclass prints public tables without "public.", so match both ways.
      const short = (qualified: string) => qualified.replace(/^public\./, "");
      const tables = wanted.map((qualified) => {
        const name = short(qualified);
        return {
          name: qualified,
          description: comments.find((c) => c.table === name)?.description ?? null,
          columns: columns.filter((c) => c.table === name).map(({ name: n, type, required }) => ({ name: n, type, required })),
          constraints: constraints
            .filter((c) => c.table === name)
            .map((c) => ({ kind: KIND[c.kind], name: c.name, definition: c.definition })),
        };
      });

      const text = tables
        .map(
          (t) =>
            `${t.name}: ${t.description ?? ""}\n` +
            `  columns: ${t.columns.map((c) => `${c.name} ${c.type}${c.required ? "" : " (optional)"}`).join(", ")}\n` +
            t.constraints.map((c) => `  ${c.kind}: ${c.definition}`).join("\n"),
        )
        .join("\n\n");

      return { content: [{ type: "text", text }], structuredContent: { tables } };
    },
  );
}
