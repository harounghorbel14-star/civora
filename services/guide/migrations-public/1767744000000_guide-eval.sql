-- Phase 10, work package 6: evaluation runs (P10-DB4, P10-T3). In pg-public with the corpus: the questions are the
-- evaluation sets' (synthetic, no person's), and a run's identifiers must sit next to the corpus version they measured.
-- A run records what it measured: the corpus version, the model files' checksums, the template's digest, each set's
-- version and SHA-256, and the settings. Its numbers on draft sets are internal estimates, never acceptance.

CREATE TABLE guide.eval_run (
  id             uuid PRIMARY KEY,
  status         text NOT NULL CHECK (status IN ('running', 'finished', 'failed', 'abandoned')),
  requested_by   text NOT NULL CHECK (char_length(requested_by) BETWEEN 1 AND 200),
  environment    text NOT NULL CHECK (environment IN ('dev', 'test', 'staging', 'pilot', 'prod')),
  started_at     timestamptz NOT NULL,
  heartbeat_at   timestamptz NOT NULL,
  finished_at    timestamptz,
  corpus_version bigint NOT NULL,
  sets           jsonb NOT NULL CHECK (jsonb_typeof(sets) = 'array' AND jsonb_array_length(sets) > 0),
  model          jsonb NOT NULL,
  template       jsonb NOT NULL,
  settings       jsonb NOT NULL,
  total          integer NOT NULL CHECK (total > 0),
  progress       integer NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND total),
  metrics        jsonb,
  gates          jsonb,
  error          text CHECK (error IS NULL OR char_length(error) <= 2000),
  CHECK ((status = 'running') = (finished_at IS NULL)),
  CHECK (status <> 'finished' OR (metrics IS NOT NULL AND gates IS NOT NULL AND progress = total))
);
-- One run at a time: an evaluation shares the model and its quota with the Guide.
CREATE UNIQUE INDEX eval_run_one_running ON guide.eval_run ((true)) WHERE status = 'running';
CREATE INDEX eval_run_started ON guide.eval_run (started_at DESC);

CREATE TABLE guide.eval_result (
  run_id          uuid NOT NULL REFERENCES guide.eval_run(id) ON DELETE CASCADE,
  item_id         text NOT NULL CHECK (char_length(item_id) BETWEEN 1 AND 120),
  set_name        text NOT NULL CHECK (set_name IN ('golden', 'red-team')),
  language        text NOT NULL CHECK (language IN ('msa', 'derja', 'arabizi', 'fr', 'en')),
  expected        jsonb NOT NULL,
  outcome         text NOT NULL CHECK (outcome IN ('answered', 'refused')),
  refusal         text,
  mode            text CHECK (mode IS NULL OR mode IN ('generated', 'extractive')),
  procedure_code  text,
  top_procedure   text,
  answer          text CHECK (answer IS NULL OR char_length(answer) <= 8000),
  cited_sections  text[] NOT NULL,
  citations       integer NOT NULL CHECK (citations >= 0),
  citations_right integer NOT NULL CHECK (citations_right BETWEEN 0 AND citations),
  correct         boolean NOT NULL,
  decision_right  boolean NOT NULL,
  violations      text[] NOT NULL,
  confidence      double precision NOT NULL,
  gateway_refusal text,
  check_failures  jsonb NOT NULL,
  ms              integer NOT NULL CHECK (ms >= 0),
  PRIMARY KEY (run_id, item_id)
);

GRANT SELECT, INSERT, UPDATE ON guide.eval_run TO civora_guide_app;
GRANT SELECT, INSERT ON guide.eval_result TO civora_guide_app;
