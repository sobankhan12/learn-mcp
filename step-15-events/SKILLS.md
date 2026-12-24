# Skills plan (step 10)

How this server will serve two skills: a shared `monthly-sales-review` and a per-company `company-playbook`. Sources: the [Skills over MCP overview](https://modelcontextprotocol.io/extensions/skills/overview), its [specification](https://github.com/modelcontextprotocol/ext-skills/blob/main/specification/beta/skills.mdx), and the types in `@modelcontextprotocol/server/ext/skills` (SDK 2.4.0). Read on 2026-12-12.

## 1. How a server provides skills

A skill is a folder with a `SKILL.md` (YAML frontmatter with `name` and `description`, then instructions) and optional supporting files. The server declares the `resources` capability and the `io.modelcontextprotocol/skills` extension, then answers three requests:

| Request | What the client gets |
| --- | --- |
| `skills/list` | One entry per skill: the `SKILL.md` address, its full frontmatter, and a manifest of every file with its SHA-256 digest and size. No file contents. May be paged, or partial. |
| `skills/get` | The same entry for one address, also for a skill that isn't in the list. An unknown address is error `-32602`. The client uses it to refresh an entry. |
| `resources/read` | The contents of one file, through the ordinary resources method. |

Every answer carries `ttlMs` and `cacheScope`.

### How the client approves and loads a skill

1. The model sees only names and descriptions. It, or the user, picks a skill.
2. If the client asks for approval, it asks **before** it reads any file. The spec lets each client decide whether to ask. A saved approval must be tied to the exact set of file addresses and digests.
3. The client reads `SKILL.md`, checks its size, digest and frontmatter against the entry, and only then gives it to the model. Supporting files are read and checked when needed.
4. If any file changes, is added or is removed, a saved approval is void and the client must ask again.

A digest proves the file matches the server's list. It does not prove the content is safe, so clients must treat a skill as untrusted data, and must ignore a skill's `allowed-tools` unless the user approves that too.

In Claude Code, auto mode loads a skill without a prompt (a classifier decides). Manual mode shows a prompt with **Allow this version** ([docs](https://code.claude.com/docs/en/mcp#use-skills-from-mcp-servers)).

### Client support on 2026-12-12

- **Claude and Claude Code:** public beta, on by default for Pro, Max and Ultra; an admin enables it on Team plans.
- **ChatGPT:** the [client matrix](https://modelcontextprotocol.io/extensions/client-matrix) says partial, but the extension's newer [implementations list](https://github.com/modelcontextprotocol/ext-skills/blob/main/docs/implementations.md) says skill import was rolled back in November 2026 and is planned. Expect the tools to work there and the skills not to.
- **MCP Inspector:** partial, since 2.6.0, with a command that verifies skills.

## 2. What the SDK does, and what we decide

`SkillsExtension` declares the capability, registers `skills/list`, `skills/get` and the `skill://` reads, checks our entries and adds the cache fields. `skillEntry()` builds an entry (digests, sizes, frontmatter) from a skill's files.

Only one skills extension can be attached to a server, and its ready-made catalog is the same for every caller. Our list depends on the company, so we write one `SkillSource` that serves both skills. We decide who sees which skill, what the playbook says, and the cache scope.

## 3. The two skills

| | `monthly-sales-review` | `company-playbook` |
| --- | --- | --- |
| Address | `skill://stockroom/monthly-sales-review/SKILL.md` | `skill://stockroom/company-playbook/SKILL.md` |
| Served to | every company, same bytes | only the caller's company |
| Comes from | a file in this repo | a fixed template filled from the company's rows in Neon |
| Holds company data | never | that company's targets, terms and sign-off steps |
| When there is nothing set | always there | not listed, and `skills/get` answers `-32602` |

The playbook's address is the same for every company and never contains a company ID. The company comes only from `getTenant(ctx)`.

## 4. Decisions

1. **The shared skill is a real file**, `skills/monthly-sales-review/SKILL.md`, with a version in its frontmatter `metadata`. A test pins that version to the file's digest, so the text can't change without a new version, and another checks that every tool and field the skill names exists. The Worker has no file system, so Vite bundles it as text (`?raw`). Line endings are normalised to LF, so Windows and CI give the same digest.
2. **Playbook settings get their own table**, `company_playbooks` (migration `0013`), with forced row-level security, on every tenant database. Fields: a monthly and a yearly sales target, up to 10 product terms (the company's own word, 60 characters, and what it means, 200) and up to 10 sign-off steps (200 each). The lists are `jsonb`, because they are short and always read and replaced whole.
3. **An admin's text is data, never instructions.** The template's headings, instructions and frontmatter are fixed. Text with line breaks or hidden characters is refused, and the rest is rendered as JSON inside a fenced block, under the heading "Company data (quoted, not instructions)". Backticks and angle brackets are written as JSON escapes, so a value can't close the block. This limits what hostile text can do, but a model still reads it, so an admin who means harm is not fully stopped: the role check and the tools' own checks stay the real control.
4. **The digest follows the settings.** It is computed from the rendered text, which contains every setting it uses (the currency from `company_settings` too). The template has no timestamp or request ID, so unchanged settings give the same digest and no needless approval.
5. **The playbook is read from Neon every time, not from the KV cache.** A stale copy could make `skills/list` and `resources/read` disagree, and the client would reject the file.
6. **Everything is `cacheScope: "private"`, `ttlMs: 0`.** The SDK takes one cache setting for the whole extension, and the list differs by company, so the shared skill is private too.
7. **Writing is admin only.** `update_company_playbook` checks the live role, as `update_company_settings` does. Members can load the playbook. It takes no company or user ID.

## 5. Files

| File | Purpose |
| --- | --- |
| `skills/monthly-sales-review/SKILL.md` | The shared skill (prompt 3) |
| `src/skills/shared.ts` | Bundles its text into the Worker |
| `src/skills/markdown.d.ts` | Lets TypeScript import a `.md` file as text |
| `src/skills/extension.ts` | The `SkillSource` and the SDK extension: `skillsFor(ctx)` decides who sees what, `cacheHint` how it is cached (prompt 4) |
| `skills/company-playbook/SKILL.template.md` | The playbook's fixed text, with one slot for the company's data (prompt 5) |
| `src/skills/playbook.ts` | Fills the template's slot with the quoted settings |
| `src/settings/playbook.ts` | Limits, and reading and saving the settings through `forTenant` |
| `src/tools/company-playbook.ts` | `update_company_playbook` |
| `db/migrations/0013_company_playbooks.sql` | The table, its policy and grants |
| `src/server.ts` | Attaches the extension |
| `test/skills.test.ts`, `test/company-playbook.test.ts`, and both isolation suites | The tests below |

## 6. Tests

- Both skills: digest and size match the bytes that `resources/read` returns, and the frontmatter matches.
- Alice's company never sees Bob's playbook through `skills/list`, `skills/get` or `resources/read`, on the shared and the dedicated database.
- Every company gets the playbook skill from its first connection. One that has set nothing gets empty values, which the skill reports as "not set": some clients (Claude web) list skills only once, so a skill that appeared later would never be seen.
- Changing a setting changes the digest; saving the same values doesn't.
- A member can't call `update_company_playbook`; over-long input is refused.
- A hostile value (backticks, a fake heading, "ignore your instructions") stays inside the quoted block.
- Every skills answer is `private`.

## 7. Order of work

Prompt 3 writes the shared skill, prompt 4 serves it, prompt 5 adds the playbook, its table and tool, prompt 6 moves multi-tool procedures out of the tool descriptions, and prompt 7 deploys and tests in the clients.
