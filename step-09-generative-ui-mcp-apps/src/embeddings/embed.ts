import { env } from "cloudflare:workers";
import { z } from "zod";
import { BGE_M3, checkVectors, MAX_TEXTS_PER_CALL, TEST_EMBEDDER, testEmbed } from "./vectors";

/**
 * Embeddings for a list of texts, and the name of the model that made them.
 * The name is stored with every passage, and a search only compares vectors
 * from the same model (lesson 19.16).
 */
export interface Embeddings {
  model: string;
  vectors: number[][];
}

/**
 * Which embedder the Worker uses, from the EMBEDDINGS variable:
 *   "bge-m3" (wrangler.jsonc, the default)  -> @cf/baai/bge-m3 through the AI binding
 *   "test"   (vitest.config.ts, .dev.vars)   -> the deterministic test embedder, no network
 * Anything else is a configuration mistake, and fails rather than guessing.
 */
export function embedderName(): string {
  // wrangler types reads the type from wrangler.jsonc ("bge-m3" only), but
  // the tests and .dev.vars may set "test", so read it as a plain string.
  const setting: string = env.EMBEDDINGS;
  switch (setting) {
    case "bge-m3":
      return BGE_M3;
    case "test":
      return TEST_EMBEDDER;
    default:
      throw new Error(`EMBEDDINGS must be "bge-m3" or "test", not "${setting}".`);
  }
}

/** The part of bge-m3's answer we use: one list of numbers per text. */
const bgeM3Output = z.object({ data: z.array(z.array(z.number())) });

/**
 * Embeds texts with the configured model, and fails loudly unless every text
 * got exactly one vector of 1,024 finite numbers (checkVectors).
 *
 * The same function embeds stored passages (add_policy_document) and the
 * user's question (search_sales_policy), so both always come from the same
 * model: vectors from two different models can't be compared, even when
 * they have the same length.
 */
export async function embed(texts: string[]): Promise<Embeddings> {
  const model = embedderName();
  if (texts.length === 0) return { model, vectors: [] };
  if (model === TEST_EMBEDDER) return { model, vectors: checkVectors(testEmbed(texts), texts.length, model) };

  const vectors: number[][] = [];
  for (let start = 0; start < texts.length; start += MAX_TEXTS_PER_CALL) {
    const batch = texts.slice(start, start + MAX_TEXTS_PER_CALL);
    const output = bgeM3Output.safeParse(await env.AI.run(BGE_M3, { text: batch }));
    if (!output.success) {
      throw new Error(`${BGE_M3} returned an answer without embeddings (no 'data' list).`);
    }
    vectors.push(...checkVectors(output.data.data, batch.length, model));
  }
  return { model, vectors };
}
