# Step 03 notes

**Live MCP URL:** https://learn-mcp-step-03.soban-mcp.workers.dev/mcp
The step 02 notes server, now reachable all three MCP ways: the four notes tools, each note as a `note://{id}` resource, and one prompt, `summarize_notes`. Its notes live in their own KV namespace (`learn-mcp-step-03-notes`), so step 02's data is untouched.

## How it works

- `src/resources/notes.ts` registers one resource template, `note://{id}`. `resources/list` returns up to 100 notes from a single KV list call, using the summary stored as key metadata. `resources/read` returns the note's text with a short header, marked `cacheScope: "private"` and `ttlMs: 0`, and a missing note is a `-32602` not-found error, never empty contents.
- `src/notes/changes.ts` passes the handler's `notify` controls to `create_note` and `delete_note`, which send `notifications/resources/list_changed` after a successful write. Only clients holding an open `subscriptions/listen` stream on the same Worker instance receive it, because the event bus lives in that instance's memory. That is fine here: the notification only means "list again", and clients re-list anyway.
- `src/prompts/summarize-notes.ts` registers `summarize_notes` with one optional argument, `customer` (I used it instead of a `tag`, because notes have a customer and a kind but no tags). It returns one user message that tells the model to page through `list_notes`, read full text with `get_note` or the `note://` resource, then summarize by account with note IDs cited. It never reads or changes notes itself.

## Why MCP prompts are rarely used today

- **Someone has to pick them.** A prompt is user-controlled: it does nothing until a person finds it in a slash or "+" menu and fills in its arguments. Most users never open those menus, so most prompts are never run.
- **Clients show them unevenly.** Claude Desktop and claude.ai list a server's prompts, but other clients hide them, show them in different places or don't support them at all. A feature that depends on a menu the client may not draw is a weak place to put your know-how.
- **They are only a starting message.** A prompt returns text once, at the start. It can't be loaded later in the chat when the model realises it needs the procedure, and the model can't choose it.
- **Arguments are strings only,** with no types or validation in the client, so anything richer has to be parsed back on the server.
- **Better tools arrived.** Clear tool descriptions handle "when to call what", and skills handle "how to do this job well". Prompts are still in the 2026-07-28 spec and not deprecated, but they are left with a narrow job: a shortcut a person runs on purpose.

## How a skill served over MCP (step 10) differs

| | MCP prompt (`summarize_notes`) | Skill over MCP (step 10) |
| --- | --- | --- |
| **Who picks it** | The user, from a menu, every time | The model, when the user's request matches the skill's short description (after the client has approved the skill) |
| **When it loads** | Once, as the first message, only when the user runs it | Its short name and description are known up front; the full instructions and any files load only when the model decides they are needed, at any point in the chat (progressive disclosure) |
| **What it can carry** | One templated message | Instructions plus supporting files (examples, checklists, reference data), versioned on the server next to the tools they use |
| **Across clients** | Depends on each client drawing a prompt menu | Works wherever the client supports the skills extension, without the user doing anything, because the model triggers it from the conversation |

Skills work better across clients because nothing depends on a person finding a menu: the user asks in plain words ("summarize this week's notes for Karachi Foods") and the model loads the skill if it fits, the same way it picks a tool. And because the server serves the skill, every client connected to it gets the same, up-to-date procedure, and from step 7 the server can serve each company its own version. The catch today is support: Skills over MCP is a Beta extension, so check the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) before relying on it.

## Tool, resource or prompt?

The rule I used: the **model** decides → tool; the **app or user** attaches data on purpose → resource; the **user** starts a ready-made task → prompt.

| Feature | Primitive | Why |
| --- | --- | --- |
| `list_notes` | Tool | The model needs to browse notes in the middle of a task (to find an ID, or to answer "what did Karachi Foods ask for?"), with parameters it chooses (`limit`, `cursor`). Read-only, so it is annotated `readOnlyHint`. |
| `get_note` | Tool | The model fetches one note's full text when it decides it needs it. This overlaps with the `note://{id}` resource on purpose: resources are attached by the app or user, and many clients don't let the model read them itself, so the model still needs a tool. |
| `create_note` | Tool | It changes data. Anything with a side effect must be a tool: resources are read-only and prompts only return messages. |
| `delete_note` | Tool | It changes data and can't be undone, so it is a tool annotated `destructiveHint`, which lets the client ask the user before running it. |
| `note://{id}` | Resource (template) | A note is reference data with a fixed address that a rep wants to attach to a chat on purpose ("use this note"). Reading it never changes anything, one template covers every note, and the client can list, cache and re-list them. |
| `summarize_notes` | Prompt | A task the user starts on purpose ("summarize my notes"), with one optional argument. It only builds the opening message and leaves the work to the tools and resources. |
| `resources/list_changed` | Notification (not a primitive) | Tells listening clients to re-list the `note://` resources after a create or delete. |

### Suggested moves

- **`summarize_notes` → a skill in step 10.** Summarizing notes is a procedure the model should load whenever a rep asks for a summary in plain words, not only when someone finds the prompt in a menu. Keep the prompt as a shortcut until then.
- **Add an optional `customer` filter to `list_notes`.** Today the prompt asks the model to page through every note and filter them itself, which costs context as notes grow. A filter on the tool would do it on the server. (KV can't filter by metadata, so this becomes a proper query in step 5, when notes move to Neon.)
- **Page `resources/list` past 100 notes.** The resource list stops at 100 notes; it should pass KV's cursor through as `nextCursor` once there are more.
- **Keep `get_note` and the resource side by side.** They look duplicated, but they serve different controllers (model vs app or user), so neither should move.

## Testing

- `npm test` runs 12 tests in the Workers runtime: the 6 notes tool tests from step 02, 3 resource tests (list, read, missing note) and 3 prompt tests (listed with an optional `customer`, tells the model to use the tools and resources, focuses on one customer).
- The `list_changed` notification was checked by hand against `npm run dev` with two curl commands: one holding a `subscriptions/listen` stream open, one creating a note. The test runner can't read one request's stream from another, so it isn't in the automated tests.
