import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getCaller } from "../auth/caller";
import { createNote, NOTE_KINDS, noteSchema } from "../notes/store";
import { notesChanged } from "../notes/changes";
import { withStorage } from "./errors";

export function registerCreateNote(server: McpServer): void {
  server.registerTool(
    "create_note",
    {
      title: "Create an account note",
      description:
        "Save a new note about a customer account, such as what was said on a call or what the customer asked for. Use this when the user wants to record, log, write down or remember something about a customer. Each call creates a new note; it never edits an existing one. Returns the new note, including its ID.",
      inputSchema: z.object({
        // The messages below are what the model sees when a call breaks the
        // schema, so each one says how to fix the input.
        customer: z
          .string({ error: "customer is required: the customer account's name, for example 'Karachi Foods'." })
          .trim()
          .min(1, "customer can't be empty: give the customer account's name.")
          .max(120, "customer must be 120 characters or fewer: use the account's name only.")
          .describe("The customer account the note is about, for example 'Karachi Foods'."),
        kind: z
          .enum(NOTE_KINDS, {
            error: `kind must be one of ${NOTE_KINDS.map((k) => `'${k}'`).join(", ")}. Use 'other' if none fits.`,
          })
          .describe(
            "What kind of contact the note records: 'call', 'meeting', 'email', 'visit', or 'other' if none of these fit.",
          ),
        text: z
          .string({ error: "text is required: the note itself." })
          .trim()
          .min(1, "text can't be empty: give the note itself.")
          .max(2000, "text must be 2,000 characters or fewer: shorten it, or split it into several notes.")
          .describe("The note itself, up to 2,000 characters, for example 'Spoke to Ali; wants a price list by Friday.'"),
      }),
      outputSchema: z.object({ note: noteSchema }),
      // Adds data but never changes or removes existing notes. Not idempotent:
      // calling it twice creates two notes.
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ customer, kind, text }, ctx) => {
      // The owner comes from the verified token, never from the tool input.
      const caller = getCaller(ctx);
      const result = await withStorage("save the note", () => createNote(caller, { customer, kind, text }));
      if (!result.ok) return result.error;

      const note = result.value;
      // A new note is a new note:// resource, so the resource list changed.
      notesChanged();
      return {
        content: [{ type: "text", text: `Saved note ${note.id} (${note.kind} with ${note.customer}).` }],
        structuredContent: { note },
      };
    },
  );
}
