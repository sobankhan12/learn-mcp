import type { Client } from "pg";
import { citeOrAbstain, thresholdFor, TOP_K, toSqlVector } from "../embeddings/vectors";

/**
 * Search by meaning (book lessons 19.13 to 19.15): the SQL, the thresholds
 * and the abstain rule, shared by search_sales_policy and find_products (and,
 * in prompt 7, by the retrieval eval, so the eval measures exactly what the
 * tools do).
 *
 * Every query here runs inside forTenant(): one transaction on the company's
 * own database (shared or dedicated), with app.tenant_id set from the
 * verified token. Each query also says org_id = $1 itself, so the
 * row-level-security policy is the second guard, not the only one
 * (test/query-org-filter.test.ts checks that).
 */

// TOP_K, THRESHOLDS, thresholdFor and citeOrAbstain live in
// src/embeddings/vectors.ts, which imports nothing, so the retrieval eval
// (scripts/eval-retrieval.ts, run by Node) applies exactly the same rule.
export { citeOrAbstain, THRESHOLDS, thresholdFor, TOP_K } from "../embeddings/vectors";

/**
 * The nearest passages of one company, from one model.
 *
 *   ORDER BY embedding <=> $2   nearest first: the form a vector index can
 *                               use later (prompt 8). Ordering by the
 *                               similarity column instead never could.
 *   embedding_model = $3        vectors from another model aren't comparable
 *   1 - distance                similarity: 1 means the same direction
 */
export const POLICY_SEARCH_SQL = `
  SELECT p.document_id, d.title, p.line, p.content,
         1 - (p.embedding <=> $2::vector) AS similarity
  FROM policy_passages AS p
  JOIN policy_documents AS d ON d.org_id = p.org_id AND d.document_id = p.document_id
  WHERE p.org_id = $1 AND p.embedding_model = $3
  ORDER BY p.embedding <=> $2::vector
  LIMIT $4`;

/** How many passages the company has, and how many from this model: to explain an empty result. */
export const POLICY_COUNT_SQL = `
  SELECT count(*)::int AS passages,
         count(*) FILTER (WHERE embedding_model = $2)::int AS from_model
  FROM policy_passages
  WHERE org_id = $1`;

/** The nearest products of one company, by the meaning of their descriptions. */
export const PRODUCT_SEARCH_SQL = `
  SELECT p.name, c.name AS category, p.list_price::float8 AS list_price, p.description,
         1 - (p.description_embedding <=> $2::vector) AS similarity
  FROM products AS p
  JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
  WHERE p.org_id = $1 AND p.description_model = $3
  ORDER BY p.description_embedding <=> $2::vector
  LIMIT $4`;

/** How many products the company has with a description, and how many embedded with this model. */
export const PRODUCT_COUNT_SQL = `
  SELECT count(*) FILTER (WHERE description IS NOT NULL)::int AS described,
         count(*) FILTER (WHERE description_model = $2)::int AS from_model
  FROM products
  WHERE org_id = $1`;

export interface PolicyPassage {
  document: string;
  title: string;
  line: number;
  content: string;
  similarity: number;
}

export interface ProductMatch {
  name: string;
  category: string;
  list_price: number;
  description: string;
  similarity: number;
}

/**
 * Why a search returned nothing, so the tool can say something useful:
 *   below_threshold  there are passages, but none is close enough (abstain)
 *   nothing_loaded   the company has no passages at all
 *   other_model      its passages were embedded with a different model:
 *                    they must be re-embedded (npm run embed)
 */
export type EmptyReason = "below_threshold" | "nothing_loaded" | "other_model";

export interface SearchResult<T> {
  matches: T[];
  abstained: boolean;
  reason: EmptyReason | null;
  threshold: number;
  model: string;
}

const round = (n: number) => Math.round(n * 1000) / 1000;

/**
 * Lets an HNSW index (migration 0012) honour the company filter: without it,
 * the index hands back its 40 nearest rows from ALL companies, the filter
 * drops the other companies' rows, and a small company in a big shared table
 * could get fewer than three results. strict_order keeps scanning, in exact
 * distance order, until enough rows pass (pgvector 0.8). Local to the
 * transaction (the third argument, true), like the company itself.
 */
async function scanUntilEnoughRows(db: Client): Promise<void> {
  await db.query("SELECT set_config('hnsw.iterative_scan', 'strict_order', true)");
}

/** Policy search for one company, on a connection already inside its tenant transaction. */
export async function searchPolicies(db: Client, orgId: string, question: number[], model: string, limit = TOP_K): Promise<SearchResult<PolicyPassage>> {
  const threshold = thresholdFor(model);
  await scanUntilEnoughRows(db);
  const rows = (
    await db.query<{ document_id: string; title: string; line: number; content: string; similarity: number }>(POLICY_SEARCH_SQL, [
      orgId,
      toSqlVector(question),
      model,
      limit,
    ])
  ).rows.map((r) => ({ document: r.document_id, title: r.title, line: r.line, content: r.content, similarity: round(Number(r.similarity)) }));
  const { matches, abstained } = citeOrAbstain(rows, threshold);
  let reason: EmptyReason | null = null;
  if (abstained) {
    if (rows.length > 0) {
      reason = "below_threshold";
    } else {
      const counts = (await db.query<{ passages: number; from_model: number }>(POLICY_COUNT_SQL, [orgId, model])).rows[0];
      reason = (counts?.passages ?? 0) === 0 ? "nothing_loaded" : "other_model";
    }
  }
  return { matches, abstained, reason, threshold, model };
}

/** Product search for one company, on a connection already inside its tenant transaction. */
export async function searchProducts(db: Client, orgId: string, query: number[], model: string, limit = TOP_K): Promise<SearchResult<ProductMatch>> {
  const threshold = thresholdFor(model);
  await scanUntilEnoughRows(db);
  const rows = (
    await db.query<{ name: string; category: string; list_price: number; description: string; similarity: number }>(PRODUCT_SEARCH_SQL, [
      orgId,
      toSqlVector(query),
      model,
      limit,
    ])
  ).rows.map((r) => ({ ...r, list_price: Number(r.list_price), similarity: round(Number(r.similarity)) }));
  const { matches, abstained } = citeOrAbstain(rows, threshold);
  let reason: EmptyReason | null = null;
  if (abstained) {
    if (rows.length > 0) {
      reason = "below_threshold";
    } else {
      const counts = (await db.query<{ described: number; from_model: number }>(PRODUCT_COUNT_SQL, [orgId, model])).rows[0];
      reason = (counts?.described ?? 0) === 0 ? "nothing_loaded" : "other_model";
    }
  }
  return { matches, abstained, reason, threshold, model };
}
