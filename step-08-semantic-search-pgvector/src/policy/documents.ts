import type { Client } from "pg";
import { toSqlVector } from "../embeddings/vectors";
import type { Passage } from "./split";

/**
 * Replacing one policy document for one company (add_policy_document).
 *
 * Runs on a connection already inside forTenant's transaction, so the three
 * steps below happen together or not at all: a search running at the same
 * time sees either the old version or the new one, never a mix, and a failure
 * half-way leaves the old version in place.
 *
 *   1. lock the document's row (if it exists) and read its version,
 *   2. write the document row: new, or version + 1 when the text changed,
 *   3. delete its old passages and insert the new ones in one statement.
 *
 * Every statement says org_id = $1 as well as relying on row-level security.
 */

/** The current version, locked until the transaction ends, so two admins replacing it at once take turns. */
export const CURRENT_DOCUMENT_SQL = `
  SELECT version, content_sha256
  FROM policy_documents
  WHERE org_id = $1 AND document_id = $2
  FOR UPDATE`;

export const UPSERT_DOCUMENT_SQL = `
  INSERT INTO policy_documents (org_id, document_id, title, content_sha256, updated_by)
  VALUES ($1, $2, $3, $4, $5)
  ON CONFLICT (org_id, document_id) DO UPDATE SET
    title = EXCLUDED.title,
    version = policy_documents.version
              + CASE WHEN policy_documents.content_sha256 = EXCLUDED.content_sha256 THEN 0 ELSE 1 END,
    content_sha256 = EXCLUDED.content_sha256,
    updated_at = now(),
    updated_by = EXCLUDED.updated_by
  RETURNING version`;

export const DELETE_PASSAGES_SQL = `
  DELETE FROM policy_passages
  WHERE org_id = $1 AND document_id = $2`;

/** All passages in one statement: one array per column, unnested into rows. */
export const INSERT_PASSAGES_SQL = `
  INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model)
  SELECT $1, $2, p.line, p.content, p.embedding::vector, $6
  FROM unnest($3::int[], $4::text[], $5::text[]) AS p(line, content, embedding)`;

export interface ReplaceResult {
  version: number;
  /** "new": first version; "replaced": the text changed; "unchanged": the same text again. */
  change: "new" | "replaced" | "unchanged";
  previousPassages: number;
}

export async function replaceDocument(
  db: Client,
  orgId: string,
  doc: { documentId: string; title: string; sha256: string; passages: Passage[]; vectors: number[][]; model: string; userId: string },
): Promise<ReplaceResult> {
  const before = (await db.query<{ version: number; content_sha256: string }>(CURRENT_DOCUMENT_SQL, [orgId, doc.documentId])).rows[0];
  const version = (await db.query<{ version: number }>(UPSERT_DOCUMENT_SQL, [orgId, doc.documentId, doc.title, doc.sha256, doc.userId])).rows[0]?.version ?? 1;
  const deleted = await db.query(DELETE_PASSAGES_SQL, [orgId, doc.documentId]);
  await db.query(INSERT_PASSAGES_SQL, [
    orgId,
    doc.documentId,
    doc.passages.map((p) => p.line),
    doc.passages.map((p) => p.content),
    doc.vectors.map(toSqlVector),
    doc.model,
  ]);
  const change = !before ? "new" : before.content_sha256 === doc.sha256 ? "unchanged" : "replaced";
  return { version, change, previousPassages: deleted.rowCount ?? 0 };
}

/** The text's SHA-256 in hex, the fingerprint stored with the document (Web Crypto, as the Worker has it). */
export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
