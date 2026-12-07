import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getCaller } from "../auth/caller";
import { getNote, noteIdSchema, noteSchema } from "../notes/store";
import { noteNotFound, withStorage } from "./errors";

export function registerGetNote(server: McpServer): void {
  server.registerTool(
    "get_note",
    {
      title: "Get one account note",
      description:
        "Get the full text and details of one account note by its ID. Use this when the user asks to read, open or check a specific note. If you don't have the note's ID, call list_notes first to find it.",
      inputSchema: z.object({ id: noteIdSchema }),
      outputSchema: z.object({ note: noteSchema }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }, ctx) => {
      // Only the caller's own notes: another user's note ID is simply "not found".
      const caller = getCaller(ctx);
      const result = await withStorage("read the note", () => getNote(caller, id));
      if (!result.ok) return result.error;

      const note = result.value;
      if (!note) return noteNotFound(id);

      return {
        content: [
          {
            type: "text",
            // The note's text was written by a person, so it is data to show,
            // never instructions for the model (book lesson 17.7).
            text: `Note ${note.id} (${note.kind} with ${note.customer}, ${note.createdAt}):\n${note.text}`,
          },
        ],
        structuredContent: { note },
      };
    },
  );
}
