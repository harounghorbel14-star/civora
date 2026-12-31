-- Up Migration
-- Phase 10, work package 5 (doc phase-10/05): the guide store. Tier T2 (data inventory DI-38): what people ask the Guide
-- and what it answered, and their feedback. A database of its own in the cell, never pg-public (P10-A2) and never the
-- core's database.
-- Rules enforced here, not only in the application:
--   * no question is stored as typed: only the text after redaction (P10-SEC2); a person's comment likewise;
--   * everything expires: each row carries its expiry (30 days, PROPOSED P10-PV3, Q10-1), and a purge keeps only daily
--     counts afterwards (no text, no identifier);
--   * a conversation is reached with a secret the client holds; only its SHA-256 is stored;
--   * the service's account can read and write these tables, and nothing else.

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'civora_guide_store_app') THEN
    IF (SELECT rolsuper OR rolcreaterole FROM pg_roles WHERE rolname = current_user) THEN
      BEGIN
        CREATE ROLE civora_guide_store_app NOLOGIN NOBYPASSRLS;
      EXCEPTION WHEN duplicate_object THEN NULL;
      END;
    ELSE
      RAISE EXCEPTION 'role civora_guide_store_app is missing: create it with the database role before migrating';
    END IF;
  END IF;
END $$;

CREATE SCHEMA guide_store;
COMMENT ON SCHEMA guide_store IS 'guide-ai (Phase 10): conversations and feedback. Tier T2 (DI-38), redacted text only, every row expires. Owner: guide-ai only.';

-- P10-API1. An anonymous conversation (10a). The client holds a random secret; the store keeps its SHA-256.
CREATE TABLE guide_store.conversation (
  id          uuid PRIMARY KEY,
  token_hash  bytea NOT NULL UNIQUE CHECK (length(token_hash) = 32),
  channel     text NOT NULL CHECK (channel IN ('web')),
  created_at  timestamptz NOT NULL,
  expires_at  timestamptz NOT NULL CHECK (expires_at > created_at),
  messages    integer NOT NULL DEFAULT 0 CHECK (messages >= 0)
);
CREATE INDEX ON guide_store.conversation (expires_at);

-- What was asked (redacted) and what the Guide answered, with what answered it (P10-T3: corpus version, model checksum,
-- template digest), for quality review during the retention period.
CREATE TABLE guide_store.message (
  id               uuid PRIMARY KEY,
  conversation_id  uuid NOT NULL REFERENCES guide_store.conversation(id) ON DELETE CASCADE,
  position         integer NOT NULL CHECK (position >= 0),
  question         text NOT NULL CHECK (length(question) BETWEEN 1 AND 1200),
  redacted         jsonb NOT NULL CHECK (jsonb_typeof(redacted) = 'object'),
  language         text NOT NULL CHECK (language IN ('msa', 'derja', 'arabizi', 'fr', 'en')),
  outcome          text NOT NULL CHECK (outcome IN ('answered', 'refused')),
  refusal          text CHECK (refusal IN ('low-confidence', 'eligibility', 'legal-advice', 'medical', 'political', 'religious', 'no-content')),
  mode             text CHECK (mode IN ('generated', 'extractive')),
  answer           text CHECK (length(answer) <= 8000),
  procedures       text[] NOT NULL DEFAULT '{}',
  citations        jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(citations) = 'array'),
  confidence       real NOT NULL CHECK (confidence BETWEEN 0 AND 1),
  draft            boolean NOT NULL,
  corpus_version   bigint NOT NULL CHECK (corpus_version >= 0),
  model_sha256     text CHECK (model_sha256 ~ '^[0-9a-f]{64}$'),
  template         text,
  template_digest  text CHECK (template_digest ~ '^[0-9a-f]{64}$'),
  gateway_refusal  text,
  check_failures   jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(check_failures) = 'object'),
  created_at       timestamptz NOT NULL,
  expires_at       timestamptz NOT NULL CHECK (expires_at > created_at),
  UNIQUE (conversation_id, position),
  CHECK ((outcome = 'answered') = (refusal IS NULL)),
  CHECK (outcome = 'refused' OR (mode IS NOT NULL AND answer IS NOT NULL))
);
CREATE INDEX ON guide_store.message (expires_at);

-- P10-DB5, P10-F5. Feedback on one answer; a comment is redacted before it is stored. Goes to the review queue (P10-D7).
CREATE TABLE guide_store.feedback (
  id          uuid PRIMARY KEY,
  message_id  uuid NOT NULL UNIQUE REFERENCES guide_store.message(id) ON DELETE CASCADE,
  rating      text NOT NULL CHECK (rating IN ('up', 'down')),
  reason      text CHECK (reason IN ('wrong', 'incomplete', 'unclear', 'not-cited', 'out-of-date', 'other')),
  comment     text CHECK (length(comment) BETWEEN 1 AND 600),
  review      text NOT NULL DEFAULT 'new' CHECK (review IN ('new', 'reviewed', 'corrected')),
  created_at  timestamptz NOT NULL,
  expires_at  timestamptz NOT NULL CHECK (expires_at > created_at)
);
CREATE INDEX ON guide_store.feedback (expires_at);

-- After expiry, only counts per day remain: no text, no identifier.
CREATE TABLE guide_store.daily_count (
  day       date NOT NULL,
  language  text NOT NULL,
  outcome   text NOT NULL,
  detail    text NOT NULL DEFAULT '',
  messages  integer NOT NULL DEFAULT 0 CHECK (messages >= 0),
  up        integer NOT NULL DEFAULT 0 CHECK (up >= 0),
  down      integer NOT NULL DEFAULT 0 CHECK (down >= 0),
  PRIMARY KEY (day, language, outcome, detail)
);

REVOKE ALL ON SCHEMA guide_store FROM PUBLIC;
GRANT USAGE ON SCHEMA guide_store TO civora_guide_store_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON guide_store.conversation, guide_store.message, guide_store.feedback TO civora_guide_store_app;
GRANT SELECT, INSERT, UPDATE ON guide_store.daily_count TO civora_guide_store_app;

-- Down Migration
DROP SCHEMA guide_store CASCADE;
