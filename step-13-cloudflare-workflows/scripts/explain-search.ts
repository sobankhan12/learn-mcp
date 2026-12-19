// Does policy search use a vector index? (book lesson 19.14)
//
//   npm run explain:search                       the real table, as the app role, for one company
//   npm run explain:search -- --scale 20000      also: the same query on 20,000 made-up passages,
//                                                without and with an HNSW index (rolled back)
//
// Part 1 runs search_sales_policy's own SQL (src/policy/search.ts) under
// EXPLAIN ANALYZE as stockroom_app, inside a transaction with the company set,
// exactly as the tool does. The question vector is one of the company's own
// passage vectors, so no model call is needed.
//
// Part 2 copies the table's shape into a TEMPORARY table, fills it with random
// unit vectors (one in every 50 rows for our company, the rest for other
// companies), and times the query before and after building an HNSW index.
// Everything is rolled back: nothing is left in the database.
//
// Dev branch only (DIRECT_DATABASE_URL and APP_DB_PASSWORD from .env.migrate).

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import { TOP_K } from "../src/embeddings/vectors.ts";

// The tool's own SQL, read from src/policy/search.ts (Node can't import that
// file directly: its imports leave out the .ts extension, as the bundler expects).
const searchSource = await readFile(join(import.meta.dirname, "..", "src", "policy", "search.ts"), "utf8");
const POLICY_SEARCH_SQL = /export const POLICY_SEARCH_SQL = `([^`]+)`/.exec(searchSource)?.[1];
if (!POLICY_SEARCH_SQL) throw new Error("Couldn't find POLICY_SEARCH_SQL in src/policy/search.ts.");

const args = process.argv.slice(2);
const orgId = args.includes("--company") ? (args[args.indexOf("--company") + 1] ?? "demo-company") : "demo-company";
const scale = args.includes("--scale") ? Number(args[args.indexOf("--scale") + 1]) : 0;
// One row in every `share` belongs to our company (default 50: fifty companies of equal size; 1: one big company).
const share = args.includes("--share") ? Number(args[args.indexOf("--share") + 1]) : 50;

function asApp(url: string, password: string): string {
  const u = new URL(url);
  u.username = "stockroom_app";
  u.password = password;
  return u.toString();
}

const plan = async (db: pg.Client, sql: string, params: unknown[]) =>
  (await db.query<{ "QUERY PLAN": string }>(`EXPLAIN (ANALYZE, COSTS OFF, SUMMARY ON) ${sql}`, params)).rows.map((r) => `   ${r["QUERY PLAN"].replace(/'\[[^\]]+\]'/g, "'[1,024 numbers]'")}`).join("\n");

try {
  const url = process.env.DIRECT_DATABASE_URL;
  const password = process.env.APP_DB_PASSWORD;
  if (!url || !password) throw new Error("Run this through npm run explain:search, which reads .env.migrate.");

  const app = new pg.Client({ connectionString: asApp(url, password) });
  await app.connect();
  try {
    await app.query("BEGIN READ ONLY");
    await app.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const sample = (
      await app.query<{ embedding: string; embedding_model: string; n: number }>(
        "SELECT embedding::text, embedding_model, count(*) OVER ()::int AS n FROM policy_passages WHERE org_id = $1 LIMIT 1",
        [orgId],
      )
    ).rows[0];
    if (!sample) throw new Error(`${orgId} has no passages: run npm run embed first.`);
    const indexes = (await app.query<{ indexname: string }>("SELECT indexname FROM pg_indexes WHERE tablename = 'policy_passages'")).rows.map((r) => r.indexname);
    console.log(`Part 1: the real policy_passages table, ${sample.n} passages for ${orgId}, as stockroom_app.`);
    console.log(`Indexes on it: ${indexes.join(", ")}\n`);
    console.log(await plan(app, POLICY_SEARCH_SQL, [orgId, sample.embedding, sample.embedding_model, TOP_K]));
    await app.query("ROLLBACK");
  } finally {
    await app.end();
  }

  if (scale > 0) {
    // As the owner: creating an index needs table ownership. A temporary
    // table vanishes on rollback, and row-level security doesn't apply to it.
    const owner = new pg.Client({ connectionString: url });
    await owner.connect();
    try {
      await owner.query("BEGIN");
      await owner.query("SET LOCAL maintenance_work_mem = '256MB'");
      await owner.query(`
        CREATE TEMPORARY TABLE scale_passages ON COMMIT DROP AS
        SELECT CASE WHEN i % $3::int = 0 THEN $1 ELSE 'other-' || (i % 49) END AS org_id,
               'doc' AS document_id, i AS line,
               (SELECT array_agg(random() - 0.5)::extensions.vector(1024) FROM generate_series(1, 1024) WHERE i > 0) AS embedding
        FROM generate_series(1, $2::int) AS i`, [orgId, scale, share]);
      await owner.query("ANALYZE scale_passages");
      const question = (await owner.query<{ v: string }>("SELECT embedding::text AS v FROM scale_passages WHERE org_id = $1 LIMIT 1", [orgId])).rows[0]?.v;
      const sql = `SELECT line, 1 - (embedding <=> $2::vector) AS similarity FROM scale_passages WHERE org_id = $1 ORDER BY embedding <=> $2::vector LIMIT ${TOP_K}`;

      console.log(`\nPart 2: ${scale} made-up passages (${Math.floor(scale / share)} for ${orgId}), no vector index:\n`);
      console.log(await plan(owner, sql, [orgId, question]));

      const started = Date.now();
      await owner.query("CREATE INDEX ON scale_passages USING hnsw (embedding extensions.vector_cosine_ops)");
      console.log(`\nBuilt an HNSW index in ${((Date.now() - started) / 1000).toFixed(1)} s. The same query, with the index:\n`);
      // strict_order: keep scanning the index until enough rows pass the company filter (pgvector 0.8).
      await owner.query("SET LOCAL hnsw.iterative_scan = strict_order");
      console.log(await plan(owner, sql, [orgId, question]));
      await owner.query("ROLLBACK");
    } finally {
      await owner.end();
    }
  }
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
