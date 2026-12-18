// Embedding basics shared by the Worker (src/embeddings/embed.ts) and the
// scripts that run on your machine (scripts/embed.ts). It imports nothing, so
// Node can run it as it is.
//
// Book: lessons 19.13 and 19.14, field guide F4.

/** The real model: BAAI's bge-m3 on Workers AI. */
export const BGE_M3 = "@cf/baai/bge-m3";

/** The deterministic stand-in for tests and CI. Not a model: see testEmbed(). */
export const TEST_EMBEDDER = "test-lexicon-v1";

/** bge-m3 returns 1,024 numbers per text, so every vector column is vector(1024). */
export const EMBEDDING_DIMENSIONS = 1024;

/** The most texts one Workers AI call takes (Cloudflare's batch limit). */
export const MAX_TEXTS_PER_CALL = 100;

export type EmbedderName = typeof BGE_M3 | typeof TEST_EMBEDDER;

/**
 * Fails loudly unless there is exactly one vector per text and every vector
 * has 1,024 finite numbers. A wrong length would be refused by Postgres
 * anyway, but only at insert time and with a less helpful message; a vector
 * of NaN or Infinity would be accepted and then match nothing sensibly.
 */
export function checkVectors(vectors: unknown, expectedCount: number, model: string): number[][] {
  if (!Array.isArray(vectors)) {
    throw new Error(`${model} returned no list of vectors.`);
  }
  if (vectors.length !== expectedCount) {
    throw new Error(`${model} returned ${vectors.length} vectors for ${expectedCount} texts.`);
  }
  vectors.forEach((vector: unknown, i) => {
    if (!Array.isArray(vector) || vector.length !== EMBEDDING_DIMENSIONS) {
      const length = Array.isArray(vector) ? vector.length : typeof vector;
      throw new Error(`${model} returned a vector of ${length} numbers for text ${i + 1}; expected ${EMBEDDING_DIMENSIONS}.`);
    }
    if (!vector.every((n) => typeof n === "number" && Number.isFinite(n))) {
      throw new Error(`${model} returned a vector with a value that isn't a finite number, for text ${i + 1}.`);
    }
  });
  return vectors as number[][];
}

/** pgvector's text form, '[0.1,0.2,...]', sent as a query parameter and cast with ::vector. */
export function toSqlVector(vector: number[]): string {
  return `[${vector.join(",")}]`;
}

/** Cosine similarity (1 - cosine distance), the same number pgvector's 1 - (a <=> b) gives. */
export function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  return normA === 0 || normB === 0 ? 0 : dot / Math.sqrt(normA * normB);
}

// ---------------------------------------------------------------------------
// Cite or abstain (lesson 19.15), shared by the search tools
// (src/policy/search.ts) and the retrieval eval (scripts/eval-retrieval.ts).
// ---------------------------------------------------------------------------

/** How many passages or products a search returns at most. */
export const TOP_K = 3;

/**
 * The lowest similarity (1 - cosine distance) a result needs, per model.
 * Below it the search abstains instead of offering the closest wrong rule.
 * Scores from different models aren't comparable, so each has its own:
 *   test-lexicon-v1  0.3, the book's value for its stand-in (lesson 19.15)
 *   bge-m3           0.5, the field guide's starting value; prompt 7 tunes it
 *                    with the question set and records the choice in NOTES.md.
 */
export const THRESHOLDS: Record<string, number> = {
  [TEST_EMBEDDER]: 0.3,
  [BGE_M3]: 0.5,
};

export function thresholdFor(model: string): number {
  const threshold = THRESHOLDS[model];
  if (threshold === undefined) throw new Error(`No similarity threshold is set for ${model}.`);
  return threshold;
}

/**
 * The cite-or-abstain rule: keep the nearest results at or above the
 * threshold; if even the nearest is below it, return nothing and abstain.
 */
export function citeOrAbstain<T extends { similarity: number }>(rows: T[], threshold: number): { matches: T[]; abstained: boolean } {
  const matches = rows.filter((r) => r.similarity >= threshold);
  return { matches, abstained: matches.length === 0 };
}

// ---------------------------------------------------------------------------
// The test embedder (field guide F4: "test-lexicon-v1").
//
// It gives the same 1,024 numbers for the same text every time, with no
// network and no Cloudflare account, so unit tests and CI can run the whole
// pipeline: split, embed, store, search, abstain. Each word is reduced to a
// simple stem, a short word list maps a few everyday words onto the words our
// policies use ("PO" and "purchase order", "refund" and "return"), and each
// remaining word switches on one of the 1,024 positions.
//
// It checks the wiring, not the quality of search by meaning: it only
// "understands" the words in its list. The real model's scores differ, so the
// threshold for each is set from the question set (lesson 19.16).
// ---------------------------------------------------------------------------

/** Words that carry no meaning for our policies. */
const STOPWORDS = new Set(
  "a an and are as at be been but by can could do does for from had has have how i if in into is it its may me might must my no not of on or our shall should so than that the their them then there these they this those to too up us was we what when where which who whom why will with would you your still out turn just".split(
    " ",
  ),
);

/** Everyday words (or two-word phrases) mapped to the word our policies use. */
const LEXICON: Record<string, string> = {
  po: "purchase-order",
  "purchase order": "purchase-order",
  off: "discount",
  reduction: "discount",
  markdown: "discount",
  rebate: "discount",
  cheaper: "discount",
  percent: "discount",
  "%": "discount",
  refund: "return",
  "send back": "return",
  "give back": "return",
  "bring back": "return",
  "take back": "return",
  exchange: "return",
  client: "customer",
  buyer: "customer",
  shop: "customer",
  retailer: "customer",
  "pay later": "credit",
  term: "credit",
  owe: "credit",
  invoice: "credit",
  bill: "credit",
  frozen: "hold",
  freeze: "hold",
  money: "pay",
  paid: "pay",
  payment: "pay",
  overdue: "late",
  unpaid: "late",
  approve: "approval",
  permission: "approval",
  allowed: "approval",
  "sign off": "approval",
  open: "opened",
  unsealed: "opened",
  seal: "opened",
  broken: "damaged",
  faulty: "damaged",
  defective: "damaged",
  day: "days",
  first: "new",
};

function stem(word: string): string {
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 5 && word.endsWith("ing")) return word.slice(0, -3);
  if (word.length > 4 && word.endsWith("ed") && !word.endsWith("eed")) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

/** The meaningful words of a text, after stemming and the word list. */
export function lexiconTokens(text: string): string[] {
  const words = (text.toLowerCase().match(/[a-z]+|%/g) ?? []).map(stem);
  const tokens: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i] ?? "";
    const pair = `${word} ${words[i + 1] ?? ""}`;
    if (LEXICON[pair]) {
      tokens.push(LEXICON[pair]);
      i++;
    } else if (LEXICON[word]) {
      tokens.push(LEXICON[word]);
    } else if (!STOPWORDS.has(word) && word.length > 1) {
      tokens.push(word);
    }
  }
  return tokens;
}

/** FNV-1a, a small fixed hash, so a word always lands on the same position. */
function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

/** One deterministic, unit-length vector of 1,024 numbers per text. */
export function testEmbed(texts: string[]): number[][] {
  return texts.map((text) => {
    const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
    const tokens = lexiconTokens(text);
    if (tokens.length === 0) {
      // A text with no meaningful words still needs a direction: a vector of
      // zeros has no cosine distance to anything (pgvector returns NaN).
      vector[0] = 1;
      return vector;
    }
    for (const token of tokens) {
      const h = hash(token);
      vector[h % EMBEDDING_DIMENSIONS] = (vector[h % EMBEDDING_DIMENSIONS] ?? 0) + 1;
    }
    const length = Math.sqrt(vector.reduce((sum, n) => sum + n * n, 0));
    return vector.map((n) => n / length);
  });
}
