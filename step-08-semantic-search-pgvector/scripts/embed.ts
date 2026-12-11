// Loads a set of sales policies into a company: splits each document into one
// passage per rule, embeds every passage (and the company's product
// descriptions) and stores them, with the model's name, in the database the
// company is placed on (shared, or its own dedicated database, step 7).
//
//   npm run embed                                   demo-company gets policies/standard
//   npm run embed -- <orgId>=enterprise             that company gets policies/enterprise
//   npm run embed -- demo-company=standard <orgId>=enterprise
//   npm run embed:production -- <orgId>=standard    the deployed server's databases
//
// Run it again after changing a policy file or the model: it replaces each
// document's passages (its version goes up only when its text changed) and
// re-embeds the products. Documents an admin added with add_policy_document
// are left alone.
//
// Where it connects: the owner role on the direct host, from .env.migrate (or
// .env.migrate.production), like the migrations. How it embeds, from the
// git-ignored .env.embed (see env.embed.example):
//   EMBEDDINGS=bge-m3   @cf/baai/bge-m3 over Cloudflare's REST API, with
//                       WORKERS_AI_ACCOUNT_ID and WORKERS_AI_API_TOKEN
//   EMBEDDINGS=test     the deterministic test embedder, offline
// The token is deliberately NOT called CLOUDFLARE_API_TOKEN: Wrangler would
// use a variable with that name for deploys too.

import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import { BGE_M3, checkVectors, MAX_TEXTS_PER_CALL, TEST_EMBEDDER, testEmbed, toSqlVector } from "../src/embeddings/vectors.ts";
import { splitPolicy } from "../src/policy/split.ts";

const ORG_ID = /^[A-Za-z0-9_-]{1,128}$/;
const SET = /^[a-z0-9-]{1,40}$/;
const POLICIES = join(import.meta.dirname, "..", "policies");

interface Embedder {
  model: string;
  embed(texts: string[]): Promise<number[][]>;
}

/** The embedder named in .env.embed. Fails before touching any database if it isn't set up. */
export function embedderFromEnv(environment: Record<string, string | undefined>): Embedder {
  // A plain string: wrangler types types EMBEDDINGS as "bge-m3" only, from wrangler.jsonc.
  const choice: string = environment.EMBEDDINGS ?? "bge-m3";
  if (choice === "test") {
    return { model: TEST_EMBEDDER, embed: async (texts) => checkVectors(testEmbed(texts), texts.length, TEST_EMBEDDER) };
  }
  if (choice !== "bge-m3") throw new Error(`EMBEDDINGS must be "bge-m3" or "test", not "${choice}".`);

  const account = environment.WORKERS_AI_ACCOUNT_ID;
  const token = environment.WORKERS_AI_API_TOKEN;
  if (!account || !token || account.includes("replace-with") || token.includes("replace-with")) {
    throw new Error("Set WORKERS_AI_ACCOUNT_ID and WORKERS_AI_API_TOKEN in .env.embed (see env.embed.example), or EMBEDDINGS=test to run offline.");
  }
  return {
    model: BGE_M3,
    async embed(texts) {
      const vectors: number[][] = [];
      for (let start = 0; start < texts.length; start += MAX_TEXTS_PER_CALL) {
        const batch = texts.slice(start, start + MAX_TEXTS_PER_CALL);
        const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${BGE_M3}`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ text: batch }),
        });
        const body = (await response.json().catch(() => null)) as { success?: boolean; result?: { data?: unknown }; errors?: { message?: string }[] } | null;
        if (!response.ok || !body?.success) {
          // Cloudflare's message only (never the token or the texts).
          const why = body?.errors?.map((e) => e.message).join("; ") || `HTTP ${response.status}`;
          throw new Error(`Workers AI refused the request: ${why}. Check the token has Workers AI permission for this account.`);
        }
        vectors.push(...checkVectors(body.result?.data, batch.length, BGE_M3));
      }
      return vectors;
    },
  };
}

interface PolicyDocument {
  documentId: string;
  title: string;
  sha256: string;
  passages: { line: number; content: string }[];
}

/** Every *.md in policies/<set>/ except README.md, split into passages. */
export async function readPolicySet(set: string): Promise<PolicyDocument[]> {
  const folder = join(POLICIES, set);
  const files = (await readdir(folder)).filter((f) => f.endsWith(".md") && f !== "README.md").sort();
  if (files.length === 0) throw new Error(`policies/${set}/ has no .md documents.`);
  return Promise.all(
    files.map(async (file) => {
      const text = await readFile(join(folder, file), "utf8");
      try {
        const { title, passages } = splitPolicy(text);
        return { documentId: file.slice(0, -3), title, sha256: createHash("sha256").update(text).digest("hex"), passages };
      } catch (error) {
        throw new Error(`policies/${set}/${file}: ${(error as Error).message}`);
      }
    }),
  );
}

export interface LoadReport {
  documents: number;
  passages: number;
  products: number;
  model: string;
}

/**
 * Embeds and stores one policy set for one company, in one transaction on the
 * company's database: everything is replaced, or nothing is.
 */
export async function loadCompany(connectionString: string, orgId: string, documents: PolicyDocument[], embedder: Embedder): Promise<LoadReport> {
  const db = new pg.Client({ connectionString });
  db.on("error", (error) => console.error(`Connection error: ${error.message}`));
  await db.connect();
  try {
    // Read the products first, then call the model, then write: the slow
    // network calls happen before the write transaction opens.
    await db.query("BEGIN READ ONLY");
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const products = (
      await db.query<{ product_id: string; description: string }>(
        "SELECT product_id, description FROM public.products WHERE org_id = $1 AND description IS NOT NULL ORDER BY product_id",
        [orgId],
      )
    ).rows;
    await db.query("COMMIT");

    const passages = documents.flatMap((d) => d.passages);
    const vectors = await embedder.embed([...passages.map((p) => p.content), ...products.map((p) => p.description)]);

    await db.query("BEGIN");
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    let next = 0;
    for (const document of documents) {
      await db.query(
        `INSERT INTO public.policy_documents (org_id, document_id, title, content_sha256, updated_by)
         VALUES ($1, $2, $3, $4, 'npm run embed')
         ON CONFLICT (org_id, document_id) DO UPDATE SET
           title = EXCLUDED.title,
           version = policy_documents.version + CASE WHEN policy_documents.content_sha256 = EXCLUDED.content_sha256 THEN 0 ELSE 1 END,
           content_sha256 = EXCLUDED.content_sha256,
           updated_at = now(),
           updated_by = EXCLUDED.updated_by`,
        [orgId, document.documentId, document.title, document.sha256],
      );
      await db.query("DELETE FROM public.policy_passages WHERE org_id = $1 AND document_id = $2", [orgId, document.documentId]);
      for (const passage of document.passages) {
        await db.query(
          `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding, embedding_model)
           VALUES ($1, $2, $3, $4, $5::extensions.vector, $6)`,
          [orgId, document.documentId, passage.line, passage.content, toSqlVector(vectors[next++] ?? []), embedder.model],
        );
      }
    }
    for (const product of products) {
      await db.query(
        `UPDATE public.products SET description_embedding = $3::extensions.vector, description_model = $4
         WHERE org_id = $1 AND product_id = $2`,
        [orgId, product.product_id, toSqlVector(vectors[next++] ?? []), embedder.model],
      );
    }
    await db.query("COMMIT");
    return { documents: documents.length, passages: passages.length, products: products.length, model: embedder.model };
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await db.end();
  }
}

/** The database a company is placed on (step 7's tenants table), as the owner's connection string. */
async function databaseFor(sharedUrl: string, orgId: string): Promise<{ binding: string; url: string }> {
  const db = new pg.Client({ connectionString: sharedUrl });
  await db.connect();
  try {
    const binding = (await db.query<{ database_binding: string | null }>("SELECT database_binding FROM public.tenants WHERE org_id = $1", [orgId])).rows[0]
      ?.database_binding;
    if (!binding) return { binding: "HYPERDRIVE", url: sharedUrl };
    const url = process.env[`DEDICATED_DATABASE_URL_${binding}`];
    if (!url || url.includes("replace-with")) throw new Error(`Company ${orgId} is placed on ${binding}, but the env file has no DEDICATED_DATABASE_URL_${binding}.`);
    return { binding, url };
  } finally {
    await db.end();
  }
}

if (import.meta.main) {
  const pairs = process.argv.slice(2);
  const jobs = (pairs.length > 0 ? pairs : ["demo-company=standard"]).map((pair) => {
    const [orgId = "", set = ""] = pair.split("=");
    if (!ORG_ID.test(orgId) || !SET.test(set)) {
      console.error(`'${pair}' isn't <companyId>=<policy set>, e.g. demo-company=standard. Sets are the folders in policies/.`);
      process.exit(1);
    }
    return { orgId, set };
  });
  const shared = process.env.DIRECT_DATABASE_URL;
  if (!shared || shared.includes("replace-with")) {
    console.error("Set DIRECT_DATABASE_URL in .env.migrate first (see env.migrate.example).");
    process.exit(1);
  }
  try {
    const embedder = embedderFromEnv(process.env);
    for (const { orgId, set } of jobs) {
      const documents = await readPolicySet(set);
      const { binding, url } = await databaseFor(shared, orgId);
      const report = await loadCompany(url, orgId, documents, embedder);
      console.log(
        `${orgId} (database ${binding}): policies/${set}: ${report.documents} documents, ${report.passages} passages, ${report.products} product descriptions, embedded with ${report.model}.`,
      );
    }
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
}
