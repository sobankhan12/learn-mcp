import { ResourceNotFoundError, ResourceTemplate, type McpServer } from "@modelcontextprotocol/server";
import { getNote, listNotes, noteIdSchema, type Note } from "../notes/store";

/**
 * Each note as a resource at note://{id}.
 *
 * Tools are chosen by the model; resources are chosen by the app or the user,
 * who attach a note to the conversation on purpose (for example from
 * claude.ai's attach menu). Reading a resource never changes anything.
 *
 * One resource template covers every note, so we register it once instead of
 * one resource per note. Its list callback is what resources/list returns.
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

export function registerNoteResources(server: McpServer): void {
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      // resources/list: every note, built from the summary already stored as
      // KV metadata, so listing needs one KV call rather than one per note.
      list: async () => {
        const { notes } = await listNotes({ limit: RESOURCE_LIST_LIMIT });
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
          const { notes } = await listNotes({ limit: RESOURCE_LIST_LIMIT });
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
    async (uri, { id }) => {
      // The template matched, but the ID still has to be a real note ID.
      const parsed = noteIdSchema.safeParse(id);
      const note = parsed.success ? await getNote(parsed.data) : null;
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
