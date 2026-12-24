import monthlySalesReview from "../../skills/monthly-sales-review/SKILL.md?raw";

/**
 * One skill as this server holds it: its folder name, and the text of each
 * file in that folder (a SKILL.md, plus any supporting files).
 */
export interface SkillFolder {
  /** Must equal the `name` in SKILL.md's frontmatter; the SDK checks it. */
  name: string;
  files: Record<string, string>;
}

/**
 * Git on Windows can check a file out with CRLF line endings, which would give
 * the same skill a different digest depending on whose computer deployed it,
 * and make clients ask users to approve it again. So we always serve LF.
 */
export const lf = (text: string): string => text.replaceAll("\r\n", "\n");

/**
 * The skills every company gets, byte for byte the same. They live in skills/,
 * in the same repo as the tools they describe, so a change to a tool and to
 * the skill that uses it is reviewed, tested and deployed together.
 *
 * These files must never hold a company's data.
 */
export const SHARED_SKILLS: readonly SkillFolder[] = [
  { name: "monthly-sales-review", files: { "SKILL.md": lf(monthlySalesReview) } },
];
