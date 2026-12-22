// Search by words beside search by meaning, for questions that name a product
// by its code or pack size ("1.5L x6", "Size 4 (40)", "900g"). Book lesson
// 19.15: add hybrid search only if the question set shows it helps.
//
//   npm run compare:products                      the embeddings model from .env.embed (bge-m3)
//   npm run compare:products -- --embedder test   the test embedder
//
// For each question in evals/product-codes.json it prints the rank of the
// expected product under three rankings of the company's products:
//
//   meaning  cosine distance on description_embedding (what find_products does)
//   words    Postgres full-text search on the name and description, any word
//            matching ('simple' dictionary, so "1.5L" and "x6" stay as they are)
//   hybrid   reciprocal rank fusion of the two: score = sum of 1 / (60 + rank)
//
// Read-only: it only runs SELECTs, for one company, on the dev branch
// (DIRECT_DATABASE_URL in .env.migrate). The owner bypasses row-level
// security, so every query names the company.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import { toSqlVector } from "../src/embeddings/vectors.ts";
import { embedderFromEnv } from "./embed.ts";

const ROOT = join(import.meta.dirname, "..");
const DEPTH = 10;
const RRF_K = 60;

interface CodeQuestion {
  question: string;
  expect: string;
}

const MEANING_SQL = `
  SELECT name AS product_name FROM products
  WHERE org_id = $1 AND description_model = $3
  ORDER BY description_embedding <=> $2::vector
  LIMIT ${DEPTH}`;

// plainto_tsquery joins the words with AND; swapping to OR ranks products by
// how many of the question's words they contain, which is how a keyword
// search box behaves.
const WORDS_SQL = `
  WITH q AS (SELECT replace(plainto_tsquery('simple', $2)::text, '&', '|')::tsquery AS query)
  SELECT name AS product_name FROM products, q
  WHERE org_id = $1 AND to_tsvector('simple', name || ' ' || coalesce(description, '')) @@ q.query
  ORDER BY ts_rank_cd(to_tsvector('simple', name || ' ' || coalesce(description, '')), q.query) DESC, name
  LIMIT ${DEPTH}`;

function fuse(...lists: string[][]): string[] {
  const score = new Map<string, number>();
  for (const list of lists) list.forEach((name, i) => score.set(name, (score.get(name) ?? 0) + 1 / (RRF_K + i + 1)));
  return [...score.entries()].sort((a, b) => b[1] - a[1]).map(([name]) => name);
}

const rankOf = (list: string[], name: string) => {
  const i = list.indexOf(name);
  return i === -1 ? "-" : String(i + 1);
};

const args = process.argv.slice(2);
const embedderFlag = args.includes("--embedder") ? args[args.indexOf("--embedder") + 1] : undefined;
const orgId = args.includes("--company") ? (args[args.indexOf("--company") + 1] ?? "demo-company") : "demo-company";

try {
  const url = process.env.DIRECT_DATABASE_URL;
  if (!url) throw new Error("DIRECT_DATABASE_URL is missing: run this through npm run compare:products, which reads .env.migrate.");
  const questions = JSON.parse(await readFile(join(ROOT, "evals", "product-codes.json"), "utf8")).questions as CodeQuestion[];
  const embedder = embedderFromEnv({ ...process.env, ...(embedderFlag ? { EMBEDDINGS: embedderFlag } : {}) });
  const vectors = await embedder.embed(questions.map((q) => q.question));

  const client = new pg.Client({ connectionString: url });
  await client.connect();
  const totals = { meaning: 0, words: 0, hybrid: 0 };
  try {
    console.log(`Product-code questions for ${orgId}, model ${embedder.model}: rank of the expected product (top 3 counts as found)\n`);
    for (const [i, q] of questions.entries()) {
      const meaning = (await client.query<{ product_name: string }>(MEANING_SQL, [orgId, toSqlVector(vectors[i] ?? []), embedder.model])).rows.map((r) => r.product_name);
      const words = (await client.query<{ product_name: string }>(WORDS_SQL, [orgId, q.question])).rows.map((r) => r.product_name);
      const hybrid = fuse(meaning, words);
      if (meaning.length === 0) throw new Error(`No product descriptions embedded with ${embedder.model} for ${orgId}: run npm run embed first.`);
      for (const [name, list] of Object.entries({ meaning, words, hybrid }) as [keyof typeof totals, string[]][]) {
        if (list.slice(0, 3).includes(q.expect)) totals[name]++;
      }
      console.log(`"${q.question}" -> ${q.expect}`);
      console.log(`   meaning ${rankOf(meaning, q.expect)}   words ${rankOf(words, q.expect)}   hybrid ${rankOf(hybrid, q.expect)}`);
    }
  } finally {
    await client.end();
  }
  console.log(`\nFound in the top three: meaning ${totals.meaning}/${questions.length}, words ${totals.words}/${questions.length}, hybrid ${totals.hybrid}/${questions.length}`);
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
