/**
 * ⚠️ A DELIBERATELY BAD tool, kept for comparison with create-note.ts.
 *
 * It is NOT registered in server.ts, so it never reaches Claude or ChatGPT.
 * See tool-design-comparison.md in the step folder for what is wrong with it.
 * To try it in the MCP Inspector, register it in a local branch only.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";

export function registerBadSave(server: McpServer): void {
  server.registerTool(
    // Vague name: save what? A note, a file, a setting, a draft?
    "save",
    {
      // No title, no description, no annotations.
      inputSchema: z.object({
        // Loose schema: any string, any length, no hint of what goes in it.
        data: z.string(),
        // A free-form "type" with no list of allowed values.
        type: z.string().optional(),
      }),
    },
    async ({ data, type }) => {
      // No ID returned, and no structured content: the model can't refer to
      // what it just saved. Errors (a KV failure) are thrown, not returned.
      await env.NOTES.put(`note:${Date.now()}`, JSON.stringify({ data, type }));
      return { content: [{ type: "text", text: "ok" }] };
    },
  );
}
