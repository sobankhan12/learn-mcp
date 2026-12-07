import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getCaller } from "../auth/caller";
import { listNotes, noteSummarySchema } from "../notes/store";
import { toolError, withStorage } from "./errors";

export function registerListNotes(server: McpServer): void {
  server.registerTool(
    "list_notes",
    {
      title: "List account notes",
      description:
        "List the signed-in user's own saved account notes, oldest first, as short summaries (ID, customer, kind, date and a preview of the text). Use this when the user wants to see, browse or find their notes, or when you need a note's ID for get_note or delete_note. It does not return a note's full text; call get_note with the ID for that. Results come in pages: if nextCursor is not null, call again with that cursor to get more.",
      inputSchema: z.object({
        limit: z
          .number({ error: "limit must be a whole number from 1 to 50." })
          .int("limit must be a whole number from 1 to 50.")
          .min(1, "limit must be at least 1.")
          .max(50, "limit can be at most 50: use the cursor to get more notes.")
          .default(20)
          .describe("How many notes to return in this page, 1 to 50. Defaults to 20."),
        cursor: z
          .string()
          .trim()
          .min(1)
          .max(1024)
          .optional()
          .describe("The nextCursor from a previous list_notes call, to get the next page. Leave out for the first page."),
      }),
      outputSchema: z.object({
        notes: z.array(noteSummarySchema).describe("This page of notes, oldest first."),
        nextCursor: z
          .string()
          .nullable()
          .describe("Pass this as cursor to get the next page, or null if there are no more notes."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ limit, cursor }, ctx) => {
      // Lists only the caller's own prefix (org:<orgId>:user:<userId>:note:).
      const caller = getCaller(ctx);
      const result = await withStorage("list the notes", () => listNotes(caller, { limit, cursor }));
      if (!result.ok) {
        // KV rejects a cursor it did not issue or that has expired. With a
        // cursor, starting again is the useful next step, not a plain retry.
        return cursor
          ? toolError(
              "Could not continue listing from that cursor; it may be invalid or expired. Call list_notes without a cursor to start again from the first page.",
            )
          : result.error;
      }
      const page = result.value;

      let summary: string;
      if (page.notes.length === 0) {
        summary = cursor
          ? "No more notes after that cursor. Call list_notes without a cursor to start again from the first page."
          : "There are no notes yet. Use create_note to add one.";
      } else {
        summary =
          `Showing ${page.notes.length} note(s)${page.nextCursor ? "; more are available with the next cursor" : ""}:\n` +
          page.notes.map((n) => `- ${n.id} · ${n.customer} · ${n.kind} · ${n.createdAt}: ${n.preview}`).join("\n");
      }

      return {
        content: [{ type: "text", text: summary }],
        structuredContent: page,
      };
    },
  );
}
