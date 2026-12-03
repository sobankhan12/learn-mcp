# Step 02 notes

**Live MCP URL:** https://learn-mcp-step-02.soban-mcp.workers.dev/mcp

A notes toolset for Stockroom's sales reps, stored in Workers KV (binding `NOTES`): `list_notes`, `get_note`, `create_note` and `delete_note`. Tested in Claude and ChatGPT (see `claude.png` and `chatgpt.png`).

## How it works

- `src/notes/store.ts` keeps each note in KV under `note:<id>`, with a small summary as key metadata so `list_notes` needs a single KV call. Nothing is kept in the Worker's memory, because every request may reach a different copy of the Worker.
- Each tool in `src/tools/` has a description that says when to use it, a tight Zod input schema (length limits, the `kind` enum, the note ID pattern), an output schema with structured content plus a short text summary, and annotations (`list_notes` and `get_note` are read-only, `delete_note` is destructive).
- `src/tools/errors.ts` turns every failure (not found, bad cursor, a KV outage) into an `isError` result that tells the model what to do next, instead of throwing.

## Bad vs good tool design

`src/tools/bad/save.ts` is a deliberately bad version of `create_note` (vague name, loose schema, no description). It is not registered on the server. `tool-design-comparison.md` explains why the good version gets called correctly more often.

## Tool-selection test

Prompts used: log a call to Karachi Foods (`create_note`, kind `call`), log a visit to Lahore Traders (`create_note`, kind `visit`), "What notes do I have so far?" (`list_notes`), "What exactly did Ali at Karachi Foods ask for?" (`get_note` with an ID from the list) and deleting the Lahore Traders note (`delete_note`, after an approval prompt). With two near-duplicate Karachi Foods notes, the model read only one with `get_note`, because one answered the question.

## Run locally

```powershell
npm install
npm run dev
npm test
```
