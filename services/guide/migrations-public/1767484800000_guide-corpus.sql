-- Up Migration
-- Phase 10, work package 2 (doc phase-10/02): the Guide's corpus on the pg-public cluster (P10-A2, ADR-003).
-- Public reference data only (tier T3, data inventory DI-37): official procedure content, its chunks, their terms for
-- BM25 and their embeddings (pgvector). No question, answer, conversation or feedback is ever stored here: those are
-- tier T2 and go to the guide store (DI-38).
-- Rules enforced here, not only in the application:
--   * every source keeps the provenance of Phase 0 §8.6 (official pages, publisher, dates, checksum, reviewer,
--     licence status);
--   * a Phase 5 draft (unreviewed) can only be a source served in dev and test (P10-DEC2); a source served anywhere
--     else is a published catalogue version, approved by four-eyes in the catalogue;
--   * every chunk cites at least one official page;
--   * the guide's account owns nothing and sees nothing of the catalogue's schema.

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'civora_guide_app') THEN
    IF (SELECT rolsuper OR rolcreaterole FROM pg_roles WHERE rolname = current_user) THEN
      BEGIN
        CREATE ROLE civora_guide_app NOLOGIN NOBYPASSRLS;
      EXCEPTION WHEN duplicate_object THEN NULL;
      END;
    ELSE
      RAISE EXCEPTION 'role civora_guide_app is missing: create it with the database role before migrating';
    END IF;
  END IF;
END $$;

CREATE EXTENSION IF NOT EXISTS vector;

CREATE SCHEMA guide;
COMMENT ON SCHEMA guide IS 'guide-ai (Phase 10): the Guide''s corpus. Tier T3 (public). Owner: guide-ai only. No conversation or feedback here (T2, guide store).';

-- The corpus version: raised by every change to the corpus, recorded by every answer and every evaluation run (P10-T3).
CREATE TABLE guide.corpus_state (
  id         boolean PRIMARY KEY DEFAULT true CHECK (id),
  version    bigint NOT NULL DEFAULT 0 CHECK (version >= 0),
  changed_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO guide.corpus_state DEFAULT VALUES;

-- P10-DB1. A source: one procedure, either a Phase 5 draft (dev and test only) or a published catalogue version.
CREATE TABLE guide.source (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind                text NOT NULL CHECK (kind IN ('curation-draft', 'catalogue-published')),
  procedure_code      text NOT NULL CHECK (procedure_code ~ '^[A-Z]{2}-[A-Z]{2,6}-[0-9]{3}$'),
  procedure_slug      text NOT NULL CHECK (procedure_slug ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  procedure_version   integer CHECK (procedure_version > 0),
  category            text,
  title               jsonb NOT NULL CHECK (jsonb_typeof(title) = 'object'),
  institution         jsonb,
  publisher           text NOT NULL CHECK (length(publisher) BETWEEN 1 AND 300),
  -- The official pages and legal texts the procedure was written from (Phase 0 §8.6: source URL, publisher, retrieval
  -- date): [{key, title, publisher, url, language, accessed_on, jort_reference}].
  official_sources    jsonb NOT NULL CHECK (jsonb_typeof(official_sources) = 'array' AND jsonb_array_length(official_sources) > 0),
  online_url          text CHECK (online_url ~ '^https://'),
  retrieved_at        timestamptz NOT NULL,
  last_verified_on    date NOT NULL,
  legal_effective_date date,
  checksum            text NOT NULL CHECK (checksum ~ '^[0-9a-f]{64}$'),
  human_reviewer      text,
  review_status       text NOT NULL CHECK (review_status IN ('unreviewed-draft', 'approved-published')),
  licence_status      text NOT NULL CHECK (length(licence_status) BETWEEN 3 AND 300),
  served_in           text NOT NULL CHECK (served_in IN ('dev-test', 'all')),
  status              text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'withdrawn')),
  registered_by       text NOT NULL CHECK (length(registered_by) BETWEEN 1 AND 200),
  registered_at       timestamptz NOT NULL DEFAULT now(),
  indexed_at          timestamptz,
  indexed_corpus_version bigint,
  UNIQUE (kind, procedure_code),
  -- A draft is unreviewed and served only in dev and test (P10-DEC2); a published version names its version and the
  -- review it passed (the catalogue's four-eyes approval with the approver's attestation, Phase 5 doc 12).
  CONSTRAINT draft_is_unreviewed CHECK ((kind = 'curation-draft') = (review_status = 'unreviewed-draft')),
  CONSTRAINT draft_only_dev_test CHECK (kind <> 'curation-draft' OR (served_in = 'dev-test' AND human_reviewer IS NULL AND procedure_version IS NULL)),
  CONSTRAINT published_is_reviewed CHECK (kind <> 'catalogue-published' OR (procedure_version IS NOT NULL AND human_reviewer IS NOT NULL))
);
COMMENT ON TABLE guide.source IS 'P10-DB1. Provenance of Phase 0 §8.6. Drafts: dev and test only (P10-DEC2).';

-- P10-DB2. A chunk: one section or one step of a procedure, in one language.
CREATE TABLE guide.chunk (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id   uuid NOT NULL REFERENCES guide.source(id) ON DELETE CASCADE,
  language    text NOT NULL CHECK (language IN ('ar', 'fr', 'en')),
  section     text NOT NULL CHECK (section IN ('overview', 'processing-time', 'online', 'step', 'document', 'condition', 'fee')),
  position    integer NOT NULL CHECK (position >= 0),
  text        text NOT NULL CHECK (length(text) BETWEEN 1 AND 4000),
  -- Every chunk cites at least one official page (the requirement's own sources; all of the procedure's for its
  -- overview).
  source_urls text[] NOT NULL CHECK (cardinality(source_urls) > 0),
  length      integer NOT NULL CHECK (length > 0),
  UNIQUE (source_id, language, section, position)
);
CREATE INDEX ON guide.chunk (source_id);

-- BM25 postings: the normalised terms of each chunk (normalisation of Phase 5, P5-A3, in the guide's own code).
CREATE TABLE guide.chunk_term (
  chunk_id uuid NOT NULL REFERENCES guide.chunk(id) ON DELETE CASCADE,
  term     text NOT NULL CHECK (length(term) BETWEEN 1 AND 80),
  tf       integer NOT NULL CHECK (tf > 0),
  PRIMARY KEY (chunk_id, term)
);
CREATE INDEX ON guide.chunk_term (term);

-- P10-DB3. Embeddings, with the model and its file's checksum. No fixed dimension: the model is PROPOSED (P10-PV2), and
-- the corpus is small enough for an exact search.
CREATE TABLE guide.embedding (
  chunk_id       uuid PRIMARY KEY REFERENCES guide.chunk(id) ON DELETE CASCADE,
  model          text NOT NULL CHECK (length(model) BETWEEN 1 AND 200),
  model_checksum text NOT NULL CHECK (model_checksum ~ '^[0-9a-f]{64}$'),
  embedding      vector NOT NULL
);

REVOKE ALL ON SCHEMA guide FROM PUBLIC;
GRANT USAGE ON SCHEMA guide TO civora_guide_app;
GRANT SELECT, UPDATE ON guide.corpus_state TO civora_guide_app;
GRANT SELECT, INSERT, UPDATE ON guide.source TO civora_guide_app;
GRANT SELECT, INSERT, DELETE ON guide.chunk, guide.chunk_term, guide.embedding TO civora_guide_app;

-- Down Migration
DROP SCHEMA guide CASCADE;
