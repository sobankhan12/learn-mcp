import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/tenant";
import { embed } from "../embeddings/embed";
import { replaceDocument, sha256Hex } from "../policy/documents";
import { MAX_DOCUMENT_CHARACTERS, MAX_RULE_CHARACTERS, MAX_RULES, PolicyFormatError, splitPolicy } from "../policy/split";
import { getTenant } from "../tenant/context";
import { adminOnly, safeErrorSummary, toolError, withStorage } from "./errors";
import { withWriteLimit } from "./write-limit";

/**
 * add_policy_document (step 8): an admin adds a sales policy, or replaces it
 * with a new version, so search_sales_policy can find and cite its rules.
 *
 * The order matters:
 *   1. the live role is an admin (a member gets a clear 403-style error),
 *   2. the text is split into one passage per numbered rule, and refused with
 *      a clear message if it is too large or has no numbered rules,
 *   3. the passages are embedded through the Worker's AI binding, BEFORE the
 *      transaction opens, so a slow model call never holds a connection,
 *   4. one transaction on the company's own database replaces the document
 *      and all its passages together (src/policy/documents.ts).
 * The company and the user come from the verified token, never from input.
 */

/** A hard cap on the request itself; splitPolicy gives the friendly limit (MAX_DOCUMENT_CHARACTERS) below it. */
const HARD_LIMIT = 100_000;

const resultSchema = z.object({
  document: z.string().describe("The document's ID, used in citations."),
  title: z.string(),
  version: z.number().describe("Goes up by one each time the document's text changes."),
  change: z.enum(["new", "replaced", "unchanged"]).describe("new: first version; replaced: the text changed; unchanged: the same text was sent again."),
  passages: z.number().describe("How many rules (passages) the document now has."),
  previous_passages: z.number().describe("How many passages the previous version had (0 if it is new)."),
  lines: z.array(z.number()).describe("The line each rule starts on, as search_sales_policy will cite it."),
  model: z.string().describe("The embeddings model the passages were embedded with."),
});

export function registerAddPolicyDocument(server: McpServer): void {
  server.registerTool(
    "add_policy_document",
    {
      title: "Add or replace a sales policy",
      description:
        "Add a sales policy document to the signed-in user's company, or replace an existing one with a new version, so " +
        "search_sales_policy can find and cite its rules. Admins only; a member gets a 'forbidden' error, so tell them an admin must " +
        "do it. The text must start with a title line '# Title', and each rule must be on its own line starting '1. ', '2. ' and so on " +
        `(an indented line continues the rule above). At most ${MAX_DOCUMENT_CHARACTERS} characters, ${MAX_RULES} rules and ` +
        `${MAX_RULE_CHARACTERS} characters per rule. Sending an existing document_id replaces that whole document: its old rules are ` +
        "removed. Show the user the document_id and the rules, and confirm with them before calling.",
      inputSchema: z.strictObject({
        document_id: z
          .string()
          .regex(/^[a-z0-9][a-z0-9-]{0,62}$/, "document_id must be lowercase letters, digits and dashes, e.g. 'discounts' or 'delivery-terms'.")
          .describe("A short, stable ID for the document, e.g. 'discounts'. The same ID replaces that document."),
        text: z
          .string()
          .min(1, "text is empty: send the whole document, starting with '# Title'.")
          .max(HARD_LIMIT, `text is far too large: a policy document may have at most ${MAX_DOCUMENT_CHARACTERS} characters. Split it into smaller documents.`)
          .describe("The whole document in Markdown: '# Title' on the first line, then numbered rules."),
      }),
      outputSchema: resultSchema,
      // It replaces the previous version of the document (its old rules are
      // removed), so it is destructive. Sending the same text again leaves the
      // same document and rules, so it is idempotent. It touches only the
      // company's own database.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    withWriteLimit(async ({ document_id, text }, ctx) => {
      const tenant = getTenant(ctx);
      const forbidden = adminOnly(tenant.role, "add_policy_document", "Ask one of your company's admins to add or replace the policy.");
      if (forbidden) return forbidden;

      let split: ReturnType<typeof splitPolicy>;
      try {
        split = splitPolicy(text);
      } catch (error) {
        if (error instanceof PolicyFormatError) return toolError(`The document wasn't saved: ${error.message}`);
        throw error;
      }

      let embedded: Awaited<ReturnType<typeof embed>>;
      try {
        embedded = await embed(split.passages.map((p) => p.content));
      } catch (error) {
        console.error("Embedding failed while adding a policy document:", JSON.stringify(safeErrorSummary(error)));
        return toolError(
          "The document wasn't saved: the embeddings model didn't answer, so its rules couldn't be made searchable. " +
            "Nothing was changed, and the previous version (if any) is still in place. Try again in a minute.",
        );
      }

      const sha256 = await sha256Hex(text);
      const result = await withStorage("save the policy document", () =>
        forTenant(ctx, (db, { orgId }) =>
          replaceDocument(db, orgId, {
            documentId: document_id,
            title: split.title,
            sha256,
            passages: split.passages,
            vectors: embedded.vectors,
            model: embedded.model,
            userId: tenant.userId,
          }),
        ),
      );
      if (!result.ok) return result.error;
      const { version, change, previousPassages } = result.value;

      const lines = split.passages.map((p) => p.line);
      const what =
        change === "new"
          ? `Added "${split.title}" (${document_id}), version ${version}`
          : change === "replaced"
            ? `Replaced "${split.title}" (${document_id}) with version ${version}; its ${previousPassages} old rule(s) were removed`
            : `"${split.title}" (${document_id}) is unchanged at version ${version}; its rules were re-embedded`;
      return {
        content: [
          {
            type: "text",
            text: `${what}. It has ${split.passages.length} rule(s), on lines ${lines.join(", ")}, now searchable with search_sales_policy.`,
          },
        ],
        structuredContent: {
          document: document_id,
          title: split.title,
          version,
          change,
          passages: split.passages.length,
          previous_passages: previousPassages,
          lines,
          model: embedded.model,
        },
      };
    }),
  );
}
