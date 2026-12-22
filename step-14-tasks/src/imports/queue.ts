import { env } from "cloudflare:workers";
import { type ImportBatch, sendGroups } from "./plan";

/**
 * Sends an import's messages to the order-imports queue (the PRODUCER side,
 * cloudflare.config.ts: ORDER_IMPORTS). Each sendBatch call stays under the
 * queue's limits (100 messages, 256 KB). A send resolves once Cloudflare has
 * written the messages to disk, so a sent message is never lost.
 *
 * It reports how many messages went out before a failure, so the caller can
 * mark exactly the unsent orders failed: the sent ones will still run.
 */
export async function sendImportBatches(messages: ImportBatch[]): Promise<{ sent: number; error?: unknown }> {
  let sent = 0;
  for (const group of sendGroups(messages)) {
    try {
      // JSON is the default content type; said here so the format is written down.
      await env.ORDER_IMPORTS.sendBatch(group.map((body) => ({ body, contentType: "json" as const })));
    } catch (error) {
      return { sent, error };
    }
    sent += group.length;
  }
  return { sent };
}
