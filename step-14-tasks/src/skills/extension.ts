import { type McpServer, ProtocolError, ProtocolErrorCode, type ServerContext } from "@modelcontextprotocol/server";
import { skillEntry, SkillsExtension, type SkillSource } from "@modelcontextprotocol/server/ext/skills";
import { getTenant } from "../tenant/context";
import { safeErrorSummary } from "../tools/errors";
import { PLAYBOOK_NAME, playbookFor } from "./playbook";
import { SHARED_SKILLS, type SkillFolder } from "./shared";

/**
 * Skills over MCP, using the SDK's own extension.
 *
 * What the SDK does for us: declares the io.modelcontextprotocol/skills
 * capability, answers skills/list and skills/get, routes resources/read for
 * skill:// addresses, works out each file's digest and size (skillEntry),
 * refuses an entry that breaks the spec's rules, and adds the cache fields.
 *
 * What we decide, all in this file: which skills each caller may see
 * (skillsFor), their addresses (BASE_URI), and how long and for whom an answer
 * may be cached (cacheHint).
 */

/**
 * Every skill's address starts with this. It names the product, never a
 * company: which company is asking comes only from the verified token.
 */
const BASE_URI = "skill://stockroom/";

/**
 * The skills this caller may see. skills/list, skills/get and resources/read
 * all go through here, so a skill left out can't be fetched by guessing its
 * address either.
 *
 * - Every signed-in member of every company gets the shared skills.
 * - They also get company-playbook, built now from their own company's
 *   settings, if it has any. Its address is the same for every company, so
 *   the address never says whose playbook it is; only the token does.
 *
 * getTenant() throws if the request has no verified company, so nobody else
 * gets any. Pass a name to look up only that skill, which spares a database
 * read when a shared one is wanted.
 */
async function skillsFor(ctx: ServerContext, name?: string): Promise<readonly SkillFolder[]> {
  getTenant(ctx);
  const shared = SHARED_SKILLS.filter((skill) => name === undefined || skill.name === name);
  if (name !== undefined && name !== PLAYBOOK_NAME) return shared;
  try {
    return [...shared, await playbookFor(ctx)];
  } catch (error) {
    // Say so, rather than leave the playbook out: "gone" and "can't be read
    // just now" are different answers. The log and the reply hold no data.
    console.error("The sales database failed while building the company playbook:", JSON.stringify(safeErrorSummary(error)));
    throw new ProtocolError(ProtocolErrorCode.InternalError, "The company playbook can't be read just now. Try again in a few seconds.");
  }
}

/** "skill://stockroom/<name>/<path>" as its two parts, or undefined if it isn't one of our addresses. */
function parseUri(uri: string): { name: string; path: string } | undefined {
  if (!uri.startsWith(BASE_URI)) return undefined;
  const [name, ...path] = uri.slice(BASE_URI.length).split("/");
  return name && path.length > 0 ? { name, path: path.join("/") } : undefined;
}

const toEntry = (skill: SkillFolder) => skillEntry(skill.name, skill.files, { baseUri: BASE_URI });

const source: SkillSource = {
  async list(_page, ctx) {
    // A handful of skills, so one page: no nextCursor.
    return { skills: await Promise.all((await skillsFor(ctx)).map(toEntry)) };
  },

  // undefined means "no such skill": the SDK answers with error -32602.
  async get(uri, ctx) {
    const wanted = parseUri(uri);
    if (wanted?.path !== "SKILL.md") return undefined;
    const [skill] = await skillsFor(ctx, wanted.name);
    return skill && toEntry(skill);
  },

  // undefined means "no such file": the SDK answers "resource not found".
  async read(uri, ctx) {
    const wanted = parseUri(uri);
    if (!wanted) return undefined;
    const [skill] = await skillsFor(ctx, wanted.name);
    const file = Object.entries(skill?.files ?? {}).find(([path]) => path === wanted.path);
    if (!file) return undefined;
    // A client reads SKILL.md only when it loads the skill, so this line in
    // the Workers logs is how to check that a skill was really used. It names
    // the company and the skill, never the file's text.
    const { orgId, requestId } = getTenant(ctx);
    console.log(JSON.stringify({ event: "skill_file_read", orgId, requestId, skill: wanted.name, path: wanted.path }));
    return { text: file[1], mimeType: "text/markdown" };
  },
};

const extension = new SkillsExtension({
  source,
  baseUri: BASE_URI,
  // One setting covers the list, the entries and the files. "private": no
  // shared cache may hand one caller's answer to another. 0: ask again each
  // time, so a changed skill is noticed straight away. This is also the SDK's
  // default; we set it so the decision is written down.
  cacheHint: { ttlMs: 0, cacheScope: "private" },
  // A broken skill is an error, not a warning that quietly drops it.
  strict: true,
});

/** Adds the skills to a server. Call it before the server connects. */
export function attachSkills(server: McpServer): void {
  extension.attach(server);
}
