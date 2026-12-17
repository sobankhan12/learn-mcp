// The retrieval eval (book lesson 19.16): asks every question in
// evals/retrieval.json as its company, and reports
//
//   found in the top three   answerable questions whose expected rule is
//                            among the first three results
//   abstained when it should off-topic questions that returned nothing
//
//   npm run eval:retrieval                  the real model (bge-m3), from .env.embed
//   npm run eval:retrieval -- --sweep       also: both numbers at other thresholds, to tune it
//   npm run eval:retrieval:ci               the test embedder, offline, and fail
//                                           (exit 1) if a number is below evals/baseline.json
//
// How it ranks: each company's policies are split with the same splitter as
// `npm run embed` and add_policy_document, embedded with the chosen model, and
// ranked by cosine similarity with the same threshold and cite-or-abstain rule
// as search_sales_policy (src/embeddings/vectors.ts). Cosine similarity here
// is the same number as pgvector's 1 - (a <=> b), so the ranking is the one
// the tool's SQL returns, without needing a database: CI needs no secrets.
// The SQL path itself (company filter, row-level security, model filter) is
// covered by test/policy-search.test.ts and the isolation suites.

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { citeOrAbstain, cosineSimilarity, THRESHOLDS, TOP_K } from "../src/embeddings/vectors.ts";
import { embedderFromEnv, readPolicySet } from "./embed.ts";

const ROOT = join(import.meta.dirname, "..");

type Expect = { document: string; line: number } | "abstain";
interface QuestionSet {
  companies: Record<string, string>;
  questions: { company: string; question: string; expect: Expect }[];
}
interface Baseline {
  [model: string]: { found: number; answerable: number; abstained: number; offTopic: number; threshold: number };
}

export interface QuestionResult {
  company: string;
  question: string;
  expect: Expect;
  /** The nearest TOP_K, before the threshold. */
  nearest: { document: string; line: number; similarity: number }[];
}

/** Embeds every company's passages and every question once, and keeps the nearest TOP_K per question. */
export async function rankAll(set: QuestionSet, embedder: { model: string; embed(texts: string[]): Promise<number[][]> }): Promise<QuestionResult[]> {
  const passages: { company: string; document: string; line: number; content: string }[] = [];
  for (const [company, policySet] of Object.entries(set.companies)) {
    for (const doc of await readPolicySet(policySet)) {
      for (const p of doc.passages) passages.push({ company, document: doc.documentId, line: p.line, content: p.content });
    }
  }
  const vectors = await embedder.embed([...passages.map((p) => p.content), ...set.questions.map((q) => q.question)]);
  const passageVectors = vectors.slice(0, passages.length);
  const questionVectors = vectors.slice(passages.length);

  return set.questions.map((q, i) => {
    const question = questionVectors[i] ?? [];
    // Only the asking company's passages, as forTenant and row-level security guarantee in the tool.
    const nearest = passages
      .map((p, j) => ({ p, similarity: cosineSimilarity(question, passageVectors[j] ?? []) }))
      .filter(({ p }) => p.company === q.company)
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, TOP_K)
      .map(({ p, similarity }) => ({ document: p.document, line: p.line, similarity: Math.round(similarity * 1000) / 1000 }));
    return { company: q.company, question: q.question, expect: q.expect, nearest };
  });
}

/** Both numbers at one threshold. */
export function score(results: QuestionResult[], threshold: number) {
  let found = 0;
  let abstained = 0;
  const rows = results.map((r) => {
    const { matches, abstained: didAbstain } = citeOrAbstain(r.nearest, threshold);
    const pass =
      r.expect === "abstain"
        ? didAbstain
        : matches.some((m) => m.document === (r.expect as { document: string }).document && m.line === (r.expect as { line: number }).line);
    if (pass && r.expect === "abstain") abstained++;
    else if (pass) found++;
    return { ...r, matches, didAbstain, pass };
  });
  const offTopic = results.filter((r) => r.expect === "abstain").length;
  return { found, answerable: results.length - offTopic, abstained, offTopic, rows };
}

const cite = (m: { document: string; line: number; similarity: number }) => `${m.document}:${m.line} (${m.similarity.toFixed(2)})`;

if (import.meta.main) {
  const args = process.argv.slice(2);
  const embedderFlag = args.includes("--embedder") ? args[args.indexOf("--embedder") + 1] : undefined;
  const check = args.includes("--check");
  const sweep = args.includes("--sweep");
  const record = args.includes("--record-baseline");
  try {
    const set = JSON.parse(await readFile(join(ROOT, "evals", "retrieval.json"), "utf8")) as QuestionSet;
    const embedder = embedderFromEnv({ ...process.env, ...(embedderFlag ? { EMBEDDINGS: embedderFlag } : {}) });
    const threshold = THRESHOLDS[embedder.model];
    if (threshold === undefined) throw new Error(`No threshold set for ${embedder.model}.`);

    const results = await rankAll(set, embedder);
    const s = score(results, threshold);

    console.log(`Retrieval eval: ${set.questions.length} questions, model ${embedder.model}, threshold ${threshold}, top ${TOP_K}\n`);
    for (const r of s.rows) {
      const expected = r.expect === "abstain" ? "abstain" : `${r.expect.document}:${r.expect.line}`;
      const got = r.didAbstain ? `abstained (nearest ${r.nearest.map(cite).join(", ") || "none"})` : r.matches.map(cite).join(", ");
      console.log(`${r.pass ? "PASS" : "FAIL"}  [${r.company}] ${r.question}\n      expected ${expected}; got ${got}`);
    }
    console.log(`\nFound in the top three:  ${s.found} of ${s.answerable}`);
    console.log(`Abstained when it should: ${s.abstained} of ${s.offTopic}`);

    if (sweep) {
      console.log("\nThreshold sweep (found in top three / abstained when it should):");
      for (let t = 0.2; t <= 0.801; t += 0.05) {
        const x = score(results, Math.round(t * 100) / 100);
        console.log(`  ${t.toFixed(2)}  ${x.found}/${x.answerable}  ${x.abstained}/${x.offTopic}${Math.abs(t - threshold) < 0.001 ? "   <- current" : ""}`);
      }
      // The two numbers that decide a threshold: the weakest right answer and the strongest off-topic match.
      const weakestRight = Math.min(...s.rows.filter((r) => r.expect !== "abstain").map((r) => r.nearest.find((n) => n.document === (r.expect as { document: string }).document && n.line === (r.expect as { line: number }).line)?.similarity ?? 0));
      const strongestOffTopic = Math.max(...s.rows.filter((r) => r.expect === "abstain").map((r) => r.nearest[0]?.similarity ?? 0));
      console.log(`\nWeakest expected rule's similarity: ${weakestRight.toFixed(3)}. Strongest off-topic match: ${strongestOffTopic.toFixed(3)}.`);
      console.log("A good threshold sits between them, with room on both sides.");
    }

    const path = join(ROOT, "evals", "baseline.json");
    const baselines = JSON.parse(await readFile(path, "utf8").catch(() => "{}")) as Baseline;
    if (record) {
      baselines[embedder.model] = { found: s.found, answerable: s.answerable, abstained: s.abstained, offTopic: s.offTopic, threshold };
      await writeFile(path, `${JSON.stringify(baselines, null, 2)}\n`);
      console.log(`\nRecorded as the baseline for ${embedder.model} in evals/baseline.json.`);
    }
    if (check) {
      const baseline = baselines[embedder.model];
      if (!baseline) throw new Error(`evals/baseline.json has no baseline for ${embedder.model}.`);
      const drops = [
        s.found < baseline.found ? `found in the top three dropped from ${baseline.found} to ${s.found}` : null,
        s.abstained < baseline.abstained ? `correct abstentions dropped from ${baseline.abstained} to ${s.abstained}` : null,
      ].filter(Boolean);
      if (drops.length > 0) {
        console.error(`\nRetrieval got worse: ${drops.join("; ")}. Fix the change, or update the baseline on purpose (--record-baseline).`);
        process.exit(1);
      }
      console.log(`\nNo drop against the baseline (${baseline.found}/${baseline.answerable} found, ${baseline.abstained}/${baseline.offTopic} abstained).`);
    }
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
}
