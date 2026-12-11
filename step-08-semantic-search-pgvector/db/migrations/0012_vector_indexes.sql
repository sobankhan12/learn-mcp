-- 0012: HNSW indexes for search by meaning (step 8, book lesson 19.14).
--
-- At today's size they are NOT used, and that is fine: EXPLAIN
-- (npm run explain:search) shows a sequential scan over the company's few
-- passages, then an exact sort by distance, in well under a millisecond.
-- The planner only switches to the index when one company's rows are many
-- thousands: on 20,000 passages for one company, the scan took 121 ms and the
-- HNSW index scan 8 ms (RETRIEVAL.md has the plans).
--
-- They are here now because building them later on a big, busy table takes
-- minutes and blocks writes, while building them on a small table is instant.
--
-- HNSW is approximate: it may miss a true nearest neighbour now and then,
-- which the retrieval question set would show as a drop. vector_cosine_ops
-- matches the <=> (cosine distance) operator the search SQL uses; an index
-- built for another operator would never be chosen.
--
-- The company filter: an approximate index returns its nearest candidates
-- first and the company filter runs after, so a small company in a big shared
-- table could get fewer than three rows back. The search code turns on
-- pgvector 0.8's iterative scan (hnsw.iterative_scan = strict_order) inside
-- each search transaction, which keeps scanning until enough rows pass the
-- filter (src/policy/search.ts).
--
-- The operator class lives in the extensions schema with the extension (0011).

CREATE INDEX IF NOT EXISTS policy_passages_embedding_hnsw
  ON public.policy_passages USING hnsw (embedding extensions.vector_cosine_ops);

CREATE INDEX IF NOT EXISTS products_description_embedding_hnsw
  ON public.products USING hnsw (description_embedding extensions.vector_cosine_ops);
