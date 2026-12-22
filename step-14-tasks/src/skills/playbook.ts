import type { ServerContext } from "@modelcontextprotocol/server";
import template from "../../skills/company-playbook/SKILL.template.md?raw";
import { getPlaybook, type PlaybookWithSettings } from "../settings/playbook";
import { lf, type SkillFolder } from "./shared";

export const PLAYBOOK_NAME = "company-playbook";
const PLACEHOLDER = "{{COMPANY_DATA}}";

/**
 * The company's settings as JSON that can't leave its code block.
 *
 * JSON keeps each value on one line inside quotes, so a value can't start a
 * heading or a list. Backticks and angle brackets are written as \u escapes
 * (still the same text to anything that reads JSON), so a value can't close
 * the ``` block or open an HTML tag either.
 */
export function quoteAsData(playbook: PlaybookWithSettings): string {
  return JSON.stringify(playbook, null, 2).replace(/[`<>]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/**
 * The whole SKILL.md: our fixed template with the company's data in its one
 * slot. It holds no date, user or request ID, so its digest changes when the
 * settings (or our template) change, and only then. That is how a client
 * knows to ask for approval again: the extension has no version field.
 */
export function renderPlaybook(playbook: PlaybookWithSettings): string {
  // A function, because replace() gives "$&" and "$1" in a plain string a
  // special meaning, and an admin may well type a "$".
  return lf(template).replace(PLACEHOLDER, () => quoteAsData(playbook));
}

/** The caller's company's playbook skill, empty values included. */
export async function playbookFor(ctx: ServerContext): Promise<SkillFolder> {
  return { name: PLAYBOOK_NAME, files: { "SKILL.md": renderPlaybook(await getPlaybook(ctx)) } };
}
