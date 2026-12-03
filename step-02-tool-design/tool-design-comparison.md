# Tool design: a bad `save` vs the good `create_note`

Both tools store a note in Workers KV. The bad one is in [`src/tools/bad/save.ts`](src/tools/bad/save.ts) and is **not registered** on the server. The good one is [`src/tools/create-note.ts`](src/tools/create-note.ts).

The model never reads the code. It only sees each tool's name, description and input schema, and later the result. So that is all this comparison looks at.

## What the model sees

| | Bad: `save` | Good: `create_note` |
| --- | --- | --- |
| Name | `save` | `create_note` |
| Description | none | What it saves, when to use it ("record, log, write down or remember something about a customer"), what it won't do ("never edits an existing one"), and what it returns |
| Inputs | `data`: any string. `type`: any string, optional | `customer`: 1 to 120 characters. `kind`: one of `call`, `meeting`, `email`, `visit` or `other`. `text`: 1 to 2,000 characters. Each one has a description and an example |
| Annotations | none, so hosts assume the worst | not read-only, not destructive, not idempotent |
| Result | `"ok"` | The new note with its ID, as a text summary and as structured content |
| Errors | thrown | `isError` with a next step |

## Why the good version gets called correctly more often

1. **The model can tell when to use it.** "save" with no description could mean a note, a file, a setting or a draft. Next to other tools, the model has to guess, so it either skips the tool when it should call it, or calls it for unrelated requests. `create_note` names the thing and lists the phrases users actually say.
2. **The schema shows what to send.** With `data: string`, the model has to decide how to pack the customer, the kind and the text into one string, and it will do that differently each time. Separate, described fields mean the same request always becomes the same arguments.
3. **The enum stops made-up values.** A free-text `type` gets "Call", "phone call", "lunch" and "followup", which can't be filtered or counted later. The `kind` enum allows exactly five values, and a wrong one comes back with a message listing them.
4. **Limits fail early and clearly.** A 50,000-character `data` is accepted by `save`. `create_note` rejects it before any code runs, and tells the model to shorten it or split it into several notes.
5. **The result lets the conversation continue.** After `"ok"`, the model has no ID, so "read that back" or "delete it" is impossible. `create_note` returns the ID, which `get_note` and `delete_note` take next. (`save` also writes keys that `list_notes` skips, so its notes effectively vanish.)
6. **Errors can be recovered from.** When KV fails, `save` throws and the model learns nothing. `create_note` says nothing was saved and to retry in a few seconds.
7. **Hosts can make safe permission choices.** With no annotations, Claude and ChatGPT treat `save` as a possibly destructive write and may ask for confirmation every time. `create_note` declares that it only adds data.

## How to see it for yourself

Register `registerBadSave` in `server.ts` on a local branch only (never deploy it). Then, in the MCP Inspector, or in Claude after `npm run dev`, try "Log that I called Ali at Karachi Foods, he wants a price list by Friday" against each version, and compare the arguments the model sends.
