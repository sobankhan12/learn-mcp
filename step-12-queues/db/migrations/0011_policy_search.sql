-- 0011: search by meaning with pgvector (step 8, book lessons 19.13 to 19.16).
--
-- Adds
--   - the pgvector extension, in its own schema `extensions`,
--   - public.policy_documents: one row per policy document per company,
--   - public.policy_passages: one row per rule (a passage), with its line
--     number and its embedding, so every answer can cite document and line,
--   - products.description (one plain sentence per sample product) and
--     products.description_embedding, so find_products can search by meaning.
--
-- Embeddings come from @cf/baai/bge-m3 on Workers AI: 1,024 numbers per
-- text, so every vector column is vector(1024). A vector of any other length
-- fails the insert, which is what we want (field guide F4). Embeddings are
-- written later by `npm run embed` and add_policy_document, never here.
--
-- Applied to every tenant database, shared and dedicated, by
-- `npm run neon:migrate:all` (TENANCY.md).

-- 1. pgvector, in its own schema.
--
-- Migration 0007 revoked EXECUTE on every function in `public` and `staging`
-- from PUBLIC, for future functions too (ALTER DEFAULT PRIVILEGES). pgvector
-- is made of functions: the `<=>` operator calls cosine_distance(). Installed
-- in `public`, its functions would be created without EXECUTE for anyone, and
-- the Worker's role couldn't run a single search. In `extensions` they keep
-- Postgres's normal default (callable by everyone), and 0007's rule for our
-- own schemas stays exactly as it was.
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA extensions;
GRANT USAGE ON SCHEMA extensions TO stockroom_app;

-- So queries can write `vector` and `<=>` without the schema name, every new
-- connection to this database looks in `extensions` after `public`. (This
-- migration itself names the schema, because the setting applies only to
-- connections opened after it.)
DO $$
BEGIN
  EXECUTE format('ALTER DATABASE %I SET search_path = "$user", public, extensions', current_database());
END
$$;

-- 2. Policy documents: one row per document per company.
--
-- document_id is a short, stable name such as 'discounts'. It appears in
-- every citation, so it never changes when the document is replaced; version
-- goes up instead. content_sha256 is the fingerprint of the text the passages
-- were made from, so a stale load can be spotted (lesson 19.14).
CREATE TABLE public.policy_documents (
  org_id         public.tenant_id NOT NULL,
  document_id    text NOT NULL CHECK (document_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  title          text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  version        integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  -- Who loaded it: a user ID from the verified token, or the script's name.
  updated_by     text NOT NULL,
  PRIMARY KEY (org_id, document_id)
);

-- 3. Passages: one row per rule.
--
-- The company sits on the same row as the vector, and in every key. In the
-- book's benchmark, a layout that kept embeddings in a separate table and
-- joined them to the company after the search returned 3 of 5 results,
-- because most of the nearest candidates belonged to other companies
-- (lesson 19.13).
--
-- line is the rule's line in the source document, counting the title and
-- blank lines, so "Discount policy, line 5" points at what a person sees.
-- embedding_model records which model made the vector: vectors from two
-- models can't be compared, so a search only reads rows from its own model
-- (lesson 19.16).
CREATE TABLE public.policy_passages (
  org_id          public.tenant_id NOT NULL,
  document_id     text NOT NULL,
  line            integer NOT NULL CHECK (line >= 1),
  content         text NOT NULL CHECK (length(content) BETWEEN 1 AND 2000),
  embedding       extensions.vector(1024) NOT NULL,
  embedding_model text NOT NULL CHECK (length(embedding_model) BETWEEN 1 AND 100),
  PRIMARY KEY (org_id, document_id, line),
  -- Replacing a document deletes its old passages with it.
  FOREIGN KEY (org_id, document_id) REFERENCES public.policy_documents (org_id, document_id) ON DELETE CASCADE
);

-- No vector index yet. With a few dozen passages per company, Postgres reads
-- them exactly in a few milliseconds, and the primary key already narrows a
-- search to one company. Prompt 8 adds an HNSW index and checks with EXPLAIN
-- when it starts to be used.

-- 4. Product descriptions, for find_products.
--
-- The model searches the description's meaning ("something to wash
-- clothes"), not the product's name. Both embedding columns are empty until
-- `npm run embed` fills them, and they are empty or filled together.
ALTER TABLE public.products
  ADD COLUMN description text CHECK (length(description) BETWEEN 1 AND 500),
  ADD COLUMN description_embedding extensions.vector(1024),
  ADD COLUMN description_model text CHECK (length(description_model) BETWEEN 1 AND 100),
  ADD CONSTRAINT products_description_embedding_with_model
    CHECK ((description_embedding IS NULL) = (description_model IS NULL));

-- 5. Row-level security, exactly as every business table (0007, 0010).
ALTER TABLE public.policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.policy_documents
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_passages FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.policy_passages
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The Worker reads passages for search_sales_policy, and add_policy_document
-- (admins only) replaces a document and its passages. No TRUNCATE for
-- anyone, the owner included (0007, 0009). products already has its grants
-- from 0006, and they cover the new columns.
GRANT SELECT, INSERT, UPDATE, DELETE ON public.policy_documents, public.policy_passages TO stockroom_app;
REVOKE TRUNCATE ON public.policy_documents, public.policy_passages FROM PUBLIC, stockroom_app, CURRENT_USER;

-- 6. One plain sentence for each sample product.
--
-- Every company seeded from the demo company has the same products by name,
-- so each company's copy gets the same description. The company is set per
-- company, the way every business write is made (0007). Listing the companies
-- works because Neon's owner role, neondb_owner, has BYPASSRLS: FORCE ROW
-- LEVEL SECURITY doesn't apply to a role with BYPASSRLS. The Worker's role
-- stockroom_app has no BYPASSRLS (0006), so this never applies to it.
CREATE TEMP TABLE sample_descriptions (name text PRIMARY KEY, description text NOT NULL) ON COMMIT DROP;
INSERT INTO sample_descriptions (name, description) VALUES
  ('Atta Flour 10kg',       'A 10 kg bag of whole wheat flour for making roti, chapati and paratha at home.'),
  ('Baby Wipes 72',         'A pack of 72 soft, unscented wet wipes for cleaning a baby''s skin during nappy changes.'),
  ('Basmati Rice 5kg',      'A 5 kg bag of long-grain basmati rice for biryani, pulao and everyday meals.'),
  ('Bath Soap 4-Pack',      'Four bars of gentle bath soap for washing hands and body every day.'),
  ('Black Tea 900g',        'A 900 g pack of strong black tea leaves for brewing doodh patti and chai.'),
  ('Cooking Oil 5L',        'A 5 litre bottle of vegetable cooking oil for frying and everyday cooking.'),
  ('Diapers Size 4 (40)',   'A pack of 40 disposable diapers in size 4 for toddlers of about 9 to 14 kg.'),
  ('Dish Soap 750ml',       'A 750 ml bottle of liquid soap for washing dishes, pots and pans by hand.'),
  ('Laundry Powder 2kg',    'A 2 kg box of washing powder for cleaning clothes in a washing machine or by hand.'),
  ('Mango Juice 1L',        'A 1 litre carton of sweet mango juice drink, best served chilled.'),
  ('Mineral Water 1.5L x6', 'Six 1.5 litre bottles of still mineral drinking water.'),
  ('Red Lentils 1kg',       'A 1 kg bag of split red lentils (masoor dal) that cook quickly into daal.'),
  ('Shampoo 400ml',         'A 400 ml bottle of shampoo for washing and conditioning hair.'),
  ('Sugar 1kg',             'A 1 kg bag of refined white sugar for tea, baking and sweets.'),
  ('Toilet Paper 12 Rolls', 'A pack of 12 rolls of soft two-ply toilet tissue for the bathroom.'),
  ('Toothpaste 150g',       'A 150 g tube of fluoride toothpaste for brushing teeth and fighting cavities.');

DO $$
DECLARE
  company text;
BEGIN
  FOR company IN SELECT DISTINCT org_id FROM public.products ORDER BY 1 LOOP
    PERFORM set_config('app.tenant_id', company, true);
    UPDATE public.products AS p
    SET description = d.description
    FROM sample_descriptions AS d
    WHERE p.org_id = company AND p.name = d.name;
  END LOOP;
END
$$;
