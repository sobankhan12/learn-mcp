import { beforeAll, describe, expect, it } from "vitest";
import copyDemoCompany from "../db/seed/copy-demo-company.sql?raw";
import standardCreditTerms from "../policies/standard/credit-terms.md?raw";
import standardDiscounts from "../policies/standard/discounts.md?raw";
import standardReturns from "../policies/standard/returns.md?raw";
import { TEST_EMBEDDER, testEmbed, toSqlVector } from "../src/embeddings/vectors";
import { splitPolicy } from "../src/policy/split";
import { rpc } from "./helpers/mcp";
import { type Connection, signUpAndConnect } from "./helpers/oauth";
import { withOwnerDb } from "./helpers/owner-db";

// Step 8, prompt 5: search_sales_policy and find_products, through the real
// MCP endpoint, with the test embedder (EMBEDDINGS=test in vitest.config.ts).
//
//   alice  the standard policies and the demo products, so searches find things
//   bob    the same company type, in the SAME shared database, with a rule
//          whose words are identical to alice's marked rule: the two vectors
//          are the same, so only row-level security and the org filter keep
//          alice's rule out of bob's answers
//   carol  nothing loaded at all

let alice: Connection;
let bob: Connection;
let carol: Connection;

/** Identical words apart from the company's name, which the test embedder ignores (one letter). */
const markedRule = (who: "A" | "B") => `Secret ${who} rule: a sales rep may give a secret discount of 77% off to the warehouse cats.`;

interface ToolResult {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
}

async function callTool(c: Connection, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const reply = await rpc(c.accessToken, "tools/call", { name, arguments: args }, name);
  expect(reply.error, `${name} ${JSON.stringify(args)}`).toBeUndefined();
  return reply.result as unknown as ToolResult;
}

/** Loads documents (and, if asked, the demo products with their embeddings) for one company, as `npm run embed` does. */
async function load(orgId: string, documents: Record<string, string>, extraRule?: string, products = false): Promise<void> {
  if (products) {
    await withOwnerDb(async (db) => {
      await db.query("BEGIN");
      await db.query("SELECT set_config('seed.target_org', $1, true)", [orgId]);
      await db.query(copyDemoCompany);
      await db.query("COMMIT");
    });
  }
  await withOwnerDb(
    async (db) => {
      for (const [documentId, text] of Object.entries(documents)) {
        const { title, passages } = splitPolicy(text);
        await db.query(
          "INSERT INTO policy_documents (org_id, document_id, title, content_sha256, updated_by) VALUES ($1, $2, $3, repeat('f', 64), 'test')",
          [orgId, documentId, title],
        );
        const vectors = testEmbed(passages.map((p) => p.content));
        for (const [i, p] of passages.entries()) {
          await db.query(
            "INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model) VALUES ($1, $2, $3, $4, $5::vector, $6)",
            [orgId, documentId, p.line, p.content, toSqlVector(vectors[i] ?? []), TEST_EMBEDDER],
          );
        }
      }
      if (extraRule) {
        await db.query("INSERT INTO policy_documents (org_id, document_id, title, content_sha256, updated_by) VALUES ($1, 'secret', 'Secret policy', repeat('f', 64), 'test')", [
          orgId,
        ]);
        await db.query(
          "INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model) VALUES ($1, 'secret', 4, $2, $3::vector, $4)",
          [orgId, extraRule, toSqlVector(testEmbed([extraRule])[0] ?? []), TEST_EMBEDDER],
        );
      }
      if (products) {
        const rows = (await db.query<{ product_id: string; description: string }>("SELECT product_id, description FROM products WHERE org_id = $1 AND description IS NOT NULL", [orgId])).rows;
        const vectors = testEmbed(rows.map((r) => r.description));
        for (const [i, r] of rows.entries()) {
          await db.query("UPDATE products SET description_embedding = $2::vector, description_model = $3 WHERE product_id = $1", [
            r.product_id,
            toSqlVector(vectors[i] ?? []),
            TEST_EMBEDDER,
          ]);
        }
      }
    },
    { tenant: orgId },
  );
}

beforeAll(async () => {
  [alice, bob, carol] = await Promise.all([signUpAndConnect(), signUpAndConnect(), signUpAndConnect()]);
  await load(alice.orgId, { discounts: standardDiscounts, returns: standardReturns, "credit-terms": standardCreditTerms }, markedRule("A"), true);
  await load(bob.orgId, {}, markedRule("B"));
}, 240_000);

describe("search_sales_policy", () => {
  it("cites the nearest rules with document, title, line and similarity", async () => {
    const result = await callTool(alice, "search_sales_policy", { question: "Can I give 12% off to a new client?" });
    const passages = result.structuredContent?.passages as { document: string; title: string; line: number; content: string; similarity: number }[];
    expect(result.structuredContent?.abstained).toBe(false);
    expect(passages.length).toBeGreaterThan(0);
    expect(passages.length).toBeLessThanOrEqual(3);
    // Rule 4 of the discount policy, on line 7: a new customer's first order, at most 5% off.
    expect(passages[0]).toMatchObject({ document: "discounts", title: "Discount policy", line: 7 });
    expect(passages[0]?.content).toContain("5% off");
    // Nearest first, and every result reached the threshold.
    const similarities = passages.map((p) => p.similarity);
    expect(similarities).toEqual([...similarities].sort((a, b) => b - a));
    expect(Math.min(...similarities)).toBeGreaterThanOrEqual(result.structuredContent?.threshold as number);
    expect(result.content[0]?.text).toContain("[Discount policy, line 7]");
  });

  it("abstains, with no passages, when nothing is close enough", async () => {
    const result = await callTool(alice, "search_sales_policy", { question: "What is the capital of France?" });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ passages: [], abstained: true, model: TEST_EMBEDDER, threshold: 0.3 });
    expect(result.structuredContent?.message).toMatch(/policies don't cover it/);
    expect(result.content[0]?.text).toMatch(/^Abstained:/);
  });

  it("says plainly when the company has no policies at all", async () => {
    const result = await callTool(carol, "search_sales_policy", { question: "Can I give 12% off to a new client?" });
    expect(result.structuredContent).toMatchObject({ passages: [], abstained: true });
    expect(result.structuredContent?.message).toMatch(/no sales policies loaded/);
  });

  it("takes no company or user from its input", async () => {
    const reply = await rpc(bob.accessToken, "tools/call", { name: "search_sales_policy", arguments: { question: markedRule("A"), org_id: alice.orgId } }, "search_sales_policy");
    expect(JSON.stringify(reply.result ?? reply.error)).toMatch(/org_id|Unrecognized key/i);
    expect(JSON.stringify(reply.result ?? reply.error)).not.toContain("Secret A rule");
  });
});

describe("one company's search never returns another company's passage (same database)", () => {
  it("bob asks with alice's exact words and gets only his own rule", async () => {
    const result = await callTool(bob, "search_sales_policy", { question: markedRule("A") });
    const passages = result.structuredContent?.passages as { content: string }[];
    // alice's rule has the very same vector (similarity 1), in the same table.
    expect(passages.map((p) => p.content)).toEqual([markedRule("B")]);
    expect(JSON.stringify(result)).not.toContain("Secret A rule");
    expect(JSON.stringify(result)).not.toContain("Discount policy");
  });

  it("and alice, asking the same, gets only hers", async () => {
    const result = await callTool(alice, "search_sales_policy", { question: markedRule("B") });
    const contents = (result.structuredContent?.passages as { content: string }[]).map((p) => p.content);
    expect(contents[0]).toBe(markedRule("A"));
    expect(contents).not.toContain(markedRule("B"));
  });

  it("carol, with nothing loaded, sees nothing of either", async () => {
    const result = await callTool(carol, "search_sales_policy", { question: markedRule("A") });
    expect(JSON.stringify(result)).not.toMatch(/Secret [AB] rule/);
  });
});

describe("find_products", () => {
  it("finds a product by what it is for, and cites the description it matched", async () => {
    const result = await callTool(alice, "find_products", { description: "powder for washing clothes", limit: 3 });
    const products = result.structuredContent?.products as { name: string; description: string; similarity: number; list_price: number }[];
    expect(result.structuredContent?.abstained).toBe(false);
    expect(products[0]?.name).toBe("Laundry Powder 2kg");
    expect(products[0]?.list_price).toBe(980);
    expect(products[0]?.description).toMatch(/washing powder/);
  });

  it("abstains when nothing in the catalogue is like it", async () => {
    const result = await callTool(alice, "find_products", { description: "a ticket to the moon" });
    expect(result.structuredContent).toMatchObject({ products: [], abstained: true });
  });

  it("never returns another company's products", async () => {
    // bob has no products at all; alice has the demo catalogue.
    const result = await callTool(bob, "find_products", { description: "powder for washing clothes", limit: 5 });
    expect(result.structuredContent).toMatchObject({ products: [], abstained: true });
    expect(JSON.stringify(result)).not.toContain("Laundry Powder");
  });
});
