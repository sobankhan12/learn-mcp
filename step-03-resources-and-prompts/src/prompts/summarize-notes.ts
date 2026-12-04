import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * The summarize_notes prompt.
 *
 * A prompt is chosen by the user (often from a slash menu), not by the model.
 * It does nothing itself: prompts/get only returns the opening message for
 * the conversation. That message then tells the model which tools and
 * resources to use, so the summary is built from live notes, not from
 * anything stored in the prompt.
 *
 * Prompt arguments are always strings, so the only argument is the optional
 * customer account to focus on.
 */
export function registerSummarizeNotes(server: McpServer): void {
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize my account notes",
      description:
        "Write a short summary of the saved account notes: what was said, follow-ups and open asks. Optionally for one customer account only.",
      argsSchema: z.object({
        customer: z
          .string()
          .trim()
          .max(120, "customer must be 120 characters or fewer: use the account's name only.")
          .optional()
          .describe("Only summarize notes about this customer account, for example 'Karachi Foods'. Leave empty for all accounts."),
      }),
    },
    ({ customer }) => {
      // An empty string from a client's form means "no filter", the same as leaving it out.
      const focus = customer ? customer : undefined;
      const scope = focus
        ? `my notes about the customer account "${focus}"`
        : "all of my account notes";

      const text = [
        `Summarize ${scope}.`,
        "",
        "How to gather the notes:",
        "1. Call the list_notes tool, and keep calling it with nextCursor until it returns null, so no note is missed.",
        focus
          ? `2. Keep only the notes whose customer matches "${focus}" (ignore differences in capitals and spacing).`
          : "2. Keep every note.",
        "3. list_notes only returns a preview, so read each kept note's full text: use the get_note tool with its ID, or read the note://{id} resource if it is already attached.",
        "",
        "How to write the summary:",
        "- Group it by customer account, newest notes first within each account.",
        "- For each account, give what was said, any follow-ups promised and any open asks from the customer, in a few short bullets.",
        "- After each bullet, cite the note ID it comes from, like (n_0mi9x2k4ba7f3q1).",
        "- Use only what the notes say. Do not invent dates, amounts or people.",
        focus
          ? `- If no notes match "${focus}", say so plainly and list the customer names that do have notes.`
          : "- If there are no notes yet, say so plainly and suggest saving one with create_note.",
        "",
        "Do not create, change or delete any notes while doing this.",
      ].join("\n");

      return {
        description: focus ? `Summary of the notes about ${focus}` : "Summary of all account notes",
        messages: [{ role: "user", content: { type: "text", text } }],
      };
    },
  );
}
