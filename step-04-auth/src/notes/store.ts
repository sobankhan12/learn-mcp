import { env } from "cloudflare:workers";
import { z } from "zod";
import type { Caller } from "../auth/caller";

/**
 * Notes storage in Workers KV.
 *
 * Every note is one KV entry under
 *
 *   org:<orgId>:user:<userId>:note:<noteId>
 *
 * The full note is the value; a small summary is also saved as the key's
 * metadata, so list_notes can show a page of notes with one KV list() call
 * instead of one get() per note.
 *
 * Notes are private to the user who wrote them, inside the company they
 * connected with. Every function here takes that owner (the Caller resolved
 * from the verified token) and builds keys only through notesPrefix(), so no
 * code path can read, list or delete outside the caller's own space. A note
 * ID from another user simply finds nothing, which looks exactly like "not
 * found": we never reveal that someone else's note exists.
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

const PREVIEW_LENGTH = 80;

/** Whose notes: the company and user from the verified token, nothing else. */
export type NotesOwner = Pick<Caller, "orgId" | "userId">;

/**
 * The one place a notes key prefix is built. Company first, then user, so a
 * company's data sits together (and could be listed or removed together) and
 * each user's notes sit together under it. The IDs cannot contain ":" (see
 * callerSchema), so one owner's prefix never matches another owner's keys.
 */
export function notesPrefix(owner: NotesOwner): string {
  return `org:${owner.orgId}:user:${owner.userId}:note:`;
}

/** A note's key. The ID must already match NOTE_ID_PATTERN (no ":" possible). */
function keyFor(owner: NotesOwner, id: string): string {
  if (!NOTE_ID_PATTERN.test(id)) throw new Error("Invalid note ID");
  return `${notesPrefix(owner)}${id}`;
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

export async function createNote(
  owner: NotesOwner,
  input: { customer: string; kind: NoteKind; text: string },
): Promise<Note> {
  const note: Note = { id: newNoteId(), ...input, createdAt: new Date().toISOString() };
  const metadata: NoteMetadata = {
    customer: note.customer,
    kind: note.kind,
    createdAt: note.createdAt,
    preview: previewOf(note.text),
  };
  await env.NOTES.put(keyFor(owner, note.id), JSON.stringify(note), { metadata });
  return note;
}

/** Returns the note, or null if there is no note with this ID. */
export async function getNote(owner: NotesOwner, id: string): Promise<Note | null> {
  const stored = await env.NOTES.get(keyFor(owner, id), "json");
  // Validate what comes back from storage too: never trust stored data's shape.
  const parsed = noteSchema.safeParse(stored);
  return parsed.success ? parsed.data : null;
}

/** Deletes the note. Returns false if it did not exist. */
export async function deleteNote(owner: NotesOwner, id: string): Promise<boolean> {
  const existing = await getNote(owner, id);
  if (!existing) return false;
  await env.NOTES.delete(keyFor(owner, id));
  return true;
}

/** One page of note summaries, oldest first, plus a cursor for the next page. */
export async function listNotes(
  owner: NotesOwner,
  options: { limit: number; cursor?: string },
): Promise<{ notes: NoteSummary[]; nextCursor: string | null }> {
  // Only this owner's prefix. KV returns only keys that start with the prefix
  // we pass, whatever cursor the client sends back, so a cursor can't widen it.
  const prefix = notesPrefix(owner);
  const page = await env.NOTES.list<NoteMetadata>({
    prefix,
    limit: options.limit,
    cursor: options.cursor,
  });

  const notes: NoteSummary[] = page.keys.flatMap((key) =>
    key.metadata ? [{ id: key.name.slice(prefix.length), ...key.metadata }] : [],
  );
  return { notes, nextCursor: page.list_complete ? null : page.cursor };
}
