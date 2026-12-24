import { describe, expect, it } from "vitest";
import enterpriseDiscounts from "../policies/enterprise/discounts.md?raw";
import standardCreditTerms from "../policies/standard/credit-terms.md?raw";
import standardDiscounts from "../policies/standard/discounts.md?raw";
import standardReturns from "../policies/standard/returns.md?raw";
import { embed, embedderName } from "../src/embeddings/embed";
import { checkVectors, cosineSimilarity, EMBEDDING_DIMENSIONS, TEST_EMBEDDER, testEmbed, toSqlVector } from "../src/embeddings/vectors";
import { PolicyFormatError, splitPolicy } from "../src/policy/split";
import { withOwnerDb } from "./helpers/owner-db";

// Step 8, prompt 4: the embedder, the test embedder and the splitter. No test
// here reaches Workers AI: vitest.config.ts sets EMBEDDINGS=test and turns
// remote bindings off.

const ones = (n: number) => Array.from({ length: n }, () => 0.5);

describe("checkVectors fails loudly", () => {
  it("accepts one vector of 1,024 finite numbers per text", () => {
    expect(checkVectors([ones(1024), ones(1024)], 2, "m")).toHaveLength(2);
  });

  it.each([
    ["a vector of the wrong length", [ones(768)], 1, /768 numbers for text 1; expected 1024/],
    ["fewer vectors than texts", [ones(1024)], 2, /1 vectors for 2 texts/],
    ["no list at all", undefined, 1, /no list of vectors/],
    ["a NaN", [[...ones(1023), Number.NaN]], 1, /isn't a finite number/],
  ])("refuses %s", (_label, vectors, count, message) => {
    expect(() => checkVectors(vectors, count, "m")).toThrow(message);
  });
});

describe("the test embedder (test-lexicon-v1)", () => {
  it("is what the Worker uses in tests, so no test calls Workers AI", async () => {
    expect(embedderName()).toBe(TEST_EMBEDDER);
    const { model, vectors } = await embed(["Do we need a PO?", "returns of opened items"]);
    expect(model).toBe(TEST_EMBEDDER);
    expect(vectors.map((v) => v.length)).toEqual([EMBEDDING_DIMENSIONS, EMBEDDING_DIMENSIONS]);
  });

  it("gives the same unit-length vector for the same text, every time", () => {
    const [a] = testEmbed(["Can I give 12% off?"]);
    const [b] = testEmbed(["Can I give 12% off?"]);
    expect(a).toEqual(b);
    expect(Math.hypot(...(a ?? []))).toBeCloseTo(1, 10);
  });

  it("puts texts that share meaning (by its word list) closer than unrelated ones", () => {
    const [po, purchaseOrder, france] = testEmbed(["Do we need a PO?", "Every purchase order needs a number.", "What is the capital of France?"]);
    expect(cosineSimilarity(po ?? [], purchaseOrder ?? [])).toBeGreaterThan(0.3);
    expect(cosineSimilarity(po ?? [], france ?? [])).toBe(0);
  });

  it("never returns a vector of zeros, which would have no cosine distance to anything", () => {
    const [empty] = testEmbed(["?? the of"]);
    expect(empty?.some((n) => n !== 0)).toBe(true);
  });
});

describe("splitting a policy into one passage per rule", () => {
  it("cites the line each rule starts on, counting the title and blank lines", () => {
    const { title, passages } = splitPolicy(standardDiscounts);
    expect(title).toBe("Discount policy");
    expect(passages).toHaveLength(6);
    expect(passages[0]).toEqual({ line: 4, content: expect.stringMatching(/^A sales rep may give up to 10% off/) });
    expect(passages.map((p) => p.line)).toEqual([4, 5, 6, 7, 8, 9]);
  });

  it("joins an indented line to the rule above it", () => {
    const { passages } = splitPolicy("# T\n\n1. First part\n   second part.\n2. Next rule.");
    expect(passages).toEqual([
      { line: 3, content: "First part second part." },
      { line: 5, content: "Next rule." },
    ]);
  });

  it("splits every sample policy, and the two companies' discount limits differ", () => {
    for (const text of [standardDiscounts, standardReturns, standardCreditTerms, enterpriseDiscounts]) {
      expect(splitPolicy(text).passages.length).toBeGreaterThanOrEqual(5);
    }
    expect(splitPolicy(standardDiscounts).passages[0]?.content).toContain("10%");
    expect(splitPolicy(enterpriseDiscounts).passages[0]?.content).toContain("15%");
  });

  it.each([
    ["no title", "1. A rule.", /first line must be the title/],
    ["no numbered rules", "# Title\n\nJust prose.", /no numbered rules/],
    ["a rule that is too long", `# T\n\n1. ${"x".repeat(1001)}`, /line 3 has 1003 characters|line 3 has 1001 characters/],
    ["too many rules", `# T\n\n${Array.from({ length: 51 }, (_, i) => `${i + 1}. Rule.`).join("\n")}`, /51 rules/],
  ])("refuses a document with %s", (_label, text, message) => {
    expect(() => splitPolicy(text)).toThrow(PolicyFormatError);
    expect(() => splitPolicy(text)).toThrow(message);
  });
});

describe("stored passages and the database", () => {
  it("stores a 1,024-number embedding and refuses any other length", async () => {
    const [vector] = testEmbed(["A sales rep may give up to 10% off."]);
    const result = await withOwnerDb(
      async (db) => {
        await db.query(
          "INSERT INTO policy_documents (org_id, document_id, title, content_sha256, updated_by) VALUES ('embed-test-co', 'discounts', 'Discount policy', repeat('d', 64), 'test')",
        );
        await db.query(
          "INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model) VALUES ('embed-test-co', 'discounts', 4, 'rule', $1::vector, $2)",
          [toSqlVector(vector ?? []), TEST_EMBEDDER],
        );
        await db.query("SAVEPOINT wrong");
        const refused = await db
          .query(
            "INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model) VALUES ('embed-test-co', 'discounts', 5, 'rule', $1::vector, 'x')",
            [toSqlVector(ones(768))],
          )
          .then(
            () => "accepted",
            (error: Error) => error.message,
          );
        await db.query("ROLLBACK TO SAVEPOINT wrong");
        const similarity = (
          await db.query<{ s: number }>("SELECT 1 - (embedding <=> $1::vector) AS s FROM policy_passages WHERE org_id = 'embed-test-co'", [
            toSqlVector(vector ?? []),
          ])
        ).rows[0]?.s;
        return { refused, similarity };
      },
      { tenant: "embed-test-co" },
    );
    expect(result.refused).toMatch(/expected 1024 dimensions, not 768/);
    expect(result.similarity).toBeCloseTo(1, 6);
  });
});
