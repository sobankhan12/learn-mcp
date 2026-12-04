import { env } from "cloudflare:workers";
import { z } from "zod";

/**
 * Notes storage in Workers KV.
 *
 * Every note is one KV entry under `note:<id>`. The full note is the value; a
 * small summary is also saved as the key's metadata, so list_notes can show
 * a page of notes with one KV list() call instead of one get() per note.
 *
 * Nothing here is kept in the Worker's memory: each call reads and writes KV,
 * so any copy of the Worker, in any data centre, sees the same notes.
 */

/** The kinds of account note a sales rep writes. */
export const NOTE_KINDS = ["call", "meeting", "email", "visit", "other"] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];

/** Note IDs look like `n_` plus 15 lowercase letters or digits, e.g. `n_0mi9x2k4ba7f3q1`. */
export const NOTE_ID_PATTERN = /^n_[0-9a-z]{15}$/;

/** Shared Zod schemas, so every tool validates and describes fields the same way. */
export const noteIdSchema = z
  .string()
  .trim()
  .regex(NOTE_ID_PATTERN, "A note ID looks like 'n_' followed by 15 letters or digits.")
  .describe("The note's ID, as returned by list_notes or create_note, for example 'n_0mi9x2k4ba7f3q1'.");

export const noteSchema = z.object({
  id: z.string().describe("The note's ID."),
  customer: z.string().describe("The customer account the note is about."),
  kind: z.enum(NOTE_KINDS).describe("What kind of contact the note records."),
  text: z.string().describe("The full note."),
  createdAt: z.string().describe("When the note was created, in ISO 8601 (UTC)."),
});
export type Note = z.infer<typeof noteSchema>;

export const noteSummarySchema = noteSchema.omit({ text: true }).extend({
  preview: z.string().describe("The first part of the note's text. Use get_note for the full text."),
});
export type NoteSummary = z.infer<typeof noteSummarySchema>;

/** What we store as KV metadata (KV allows at most 1,024 bytes, so keep it small). */
type NoteMetadata = Omit<NoteSummary, "id">;

const KEY_PREFIX = "note:";
const PREVIEW_LENGTH = 80;

function keyFor(id: string): string {
  return `${KEY_PREFIX}${id}`;
}

/**
 * A new note ID: the creation time in base 36, then random characters.
 * Starting with the time makes KV (which lists keys in alphabetical order)
 * list notes oldest first.
 */
function newNoteId(): string {
  const time = Date.now().toString(36).padStart(9, "0");
  const random = Array.from(crypto.getRandomValues(new Uint8Array(6)), (byte) =>
    (byte % 36).toString(36),
  ).join("");
  return `n_${time}${random}`;
}

function previewOf(text: string): string {
  return text.length > PREVIEW_LENGTH ? `${text.slice(0, PREVIEW_LENGTH - 1)}…` : text;
}

export async function createNote(input: { customer: string; kind: NoteKind; text: string }): Promise<Note> {
  const note: Note = { id: newNoteId(), ...input, createdAt: new Date().toISOString() };
  const metadata: NoteMetadata = {
    customer: note.customer,
    kind: note.kind,
    createdAt: note.createdAt,
    preview: previewOf(note.text),
  };
  await env.NOTES.put(keyFor(note.id), JSON.stringify(note), { metadata });
  return note;
}

/** Returns the note, or null if there is no note with this ID. */
export async function getNote(id: string): Promise<Note | null> {
  const stored = await env.NOTES.get(keyFor(id), "json");
  // Validate what comes back from storage too: never trust stored data's shape.
  const parsed = noteSchema.safeParse(stored);
  return parsed.success ? parsed.data : null;
}

/** Deletes the note. Returns false if it did not exist. */
export async function deleteNote(id: string): Promise<boolean> {
  const existing = await getNote(id);
  if (!existing) return false;
  await env.NOTES.delete(keyFor(id));
  return true;
}

/** One page of note summaries, oldest first, plus a cursor for the next page. */
export async function listNotes(options: {
  limit: number;
  cursor?: string;
}): Promise<{ notes: NoteSummary[]; nextCursor: string | null }> {
  const page = await env.NOTES.list<NoteMetadata>({
    prefix: KEY_PREFIX,
    limit: options.limit,
    cursor: options.cursor,
  });

  const notes: NoteSummary[] = page.keys.flatMap((key) =>
    key.metadata ? [{ id: key.name.slice(KEY_PREFIX.length), ...key.metadata }] : [],
  );
  return { notes, nextCursor: page.list_complete ? null : page.cursor };
}
