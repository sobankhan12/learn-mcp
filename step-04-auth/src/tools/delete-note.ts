import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getCaller } from "../auth/caller";
import { notesChanged } from "../notes/changes";
import { deleteNote, noteIdSchema } from "../notes/store";
import { noteNotFound, withStorage } from "./errors";

export function registerDeleteNote(server: McpServer): void {
  server.registerTool(
    "delete_note",
    {
      title: "Delete an account note",
      description:
        "Permanently delete one account note by its ID. Use this only when the user asks to delete or remove a specific note. A deleted note cannot be recovered. If you don't have the note's ID, call list_notes first to find it.",
      inputSchema: z.object({ id: noteIdSchema }),
      outputSchema: z.object({
        id: z.string().describe("The ID of the note that was deleted."),
        deleted: z.boolean().describe("True when the note was deleted."),
      }),
      // Destructive: it removes data for good, so hosts should ask the user
      // first. Idempotent: deleting the same note twice leaves the same state.
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }, ctx) => {
      // Only the caller's own notes: another user's note ID is simply "not found".
      const caller = getCaller(ctx);
      const result = await withStorage("delete the note", () => deleteNote(caller, id));
      if (!result.ok) return result.error;
      if (!result.value) return noteNotFound(id, ", so nothing was deleted");

      // Only announce a change when a note was really removed.
      notesChanged();

      return {
        content: [{ type: "text", text: `Deleted note ${id}.` }],
        structuredContent: { id, deleted: true },
      };
    },
  );
}
