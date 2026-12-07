import { ResourceNotFoundError, ResourceTemplate, type McpServer } from "@modelcontextprotocol/server";
import { getCaller } from "../auth/caller";
import { getNote, listNotes, noteIdSchema, type Note, type NotesOwner } from "../notes/store";

/**
 * Each note as a resource at note://{id}.
 *
 * Tools are chosen by the model; resources are chosen by the app or the user,
 * who attach a note to the conversation on purpose (for example from
 * claude.ai's attach menu). Reading a resource never changes anything.
 *
 * One resource template covers every note, so we register it once instead of
 * one resource per note. Its list callback is what resources/list returns.
 *
 * Like the tools, every callback sees only the caller's own notes. note://{id}
 * holds no user or company: the owner always comes from the verified token,
 * so the same URI read by another user finds nothing ("not found").
 */

/** resources/list returns at most this many notes, from one KV list() call. */
const RESOURCE_LIST_LIMIT = 100;

function uriFor(id: string): string {
  return `note://${id}`;
}

/** The text a client attaches: a short header, then the note itself. */
function renderNote(note: Note): string {
  return `Customer: ${note.customer}\nKind: ${note.kind}\nCreated: ${note.createdAt}\nNote ID: ${note.id}\n\n${note.text}`;
}

/**
 * `owner` is the caller of this request, from the token, passed in when the
 * server is built (see createServer). Completion callbacks are the one handler
 * the SDK calls without a request context, so they use it; the list and read
 * callbacks read the caller from their own context, like the tools do.
 */
export function registerNoteResources(server: McpServer, owner: NotesOwner | undefined): void {
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      // resources/list: every note, built from the summary already stored as
      // KV metadata, so listing needs one KV call rather than one per note.
      list: async (ctx) => {
        const { notes } = await listNotes(getCaller(ctx), { limit: RESOURCE_LIST_LIMIT });
        return {
          resources: notes.map((n) => ({
            uri: uriFor(n.id),
            name: n.id,
            title: `${n.customer} · ${n.kind} · ${n.createdAt.slice(0, 10)}`,
            description: n.preview,
            mimeType: "text/plain",
            annotations: { lastModified: n.createdAt },
          })),
        };
      },
      // Lets clients that support completion suggest note IDs as the user types.
      complete: {
        id: async (value) => {
          // No caller, no suggestions: never fall back to anyone else's notes.
          if (!owner) return [];
          const { notes } = await listNotes(owner, { limit: RESOURCE_LIST_LIMIT });
          return notes.map((n) => n.id).filter((id) => id.startsWith(value));
        },
      },
    }),
    {
      title: "Account note",
      description:
        "One saved account note: the customer, the kind of contact, when it was written and the full text. Attach it to give the conversation that note's context.",
      mimeType: "text/plain",
      // Notes change at any time, and from step 4 they belong to one user,
      // so no shared cache may keep them and no client should reuse a copy.
      cacheHint: { ttlMs: 0, cacheScope: "private" },
    },
    // resources/read
    async (uri, { id }, ctx) => {
      // The template matched, but the ID still has to be a real note ID.
      const parsed = noteIdSchema.safeParse(id);
      const note = parsed.success ? await getNote(getCaller(ctx), parsed.data) : null;
      // The spec says a missing resource is an error (-32602), never an
      // empty contents array.
      if (!note) {
        throw new ResourceNotFoundError(uri.href, `No note exists at ${uri.href}. List the resources to see the notes that exist.`);
      }
      return {
        contents: [{ uri: uri.href, mimeType: "text/plain", text: renderNote(note) }],
      };
    },
  );
}
