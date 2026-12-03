import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/** True if the runtime's Intl data knows this IANA time zone. */
function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

export function registerGetTime(server: McpServer): void {
  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Return the current date and time in a time zone. Use this when the user asks what time or date it is, here or somewhere else. Pass an IANA time zone name such as 'Asia/Karachi' or 'America/New_York'; it defaults to UTC.",
      inputSchema: z.object({
        timezone: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .optional()
          .describe("IANA time zone name, for example 'Europe/London'. Defaults to 'UTC'."),
      }),
      outputSchema: z.object({
        timezone: z.string().describe("The time zone used."),
        iso: z.string().describe("The current instant in ISO 8601 (UTC)."),
        formatted: z.string().describe("The current date and time in that time zone, for people."),
      }),
      // Read-only, but not idempotent: the answer changes every second.
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ timezone = "UTC" }) => {
      if (!isValidTimeZone(timezone)) {
        // A recoverable error the model can read and fix, instead of a throw.
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Unknown time zone '${timezone}'. Use an IANA name such as 'Asia/Karachi', 'Europe/London' or 'UTC'.`,
            },
          ],
        };
      }

      const now = new Date();
      const formatted = new Intl.DateTimeFormat("en-US", {
        timeZone: timezone,
        dateStyle: "full",
        timeStyle: "long",
      }).format(now);
      const output = { timezone, iso: now.toISOString(), formatted };

      return {
        content: [{ type: "text", text: `It is ${formatted} (${timezone}).` }],
        structuredContent: output,
      };
    },
  );
}
