-- Up Migration
-- Phase 10, work package 11, part a (P10-D11; doc phase-10/15): the hand-off to a person. A person who asked the Guide
-- something asks for a person instead; an agent of the cell operator's call centre (Keycloak role guide-agent) reads the
-- conversation as the store holds it (redacted, P10-SEC2), takes the hand-off, and answers it in writing.
--   * handoff: at most one per conversation, and it goes with the conversation (30 days anonymous, 90 in a person's
--     history; deleted with it when the person deletes it or turns the history off). The person's note is redacted
--     like a question; an agent's answer that looks like personal data is refused before it gets here (guide-ai).
--   * The database holds the rules of who may do what: only the agent who took a hand-off answers it, an answer needs
--     the hand-off taken, and nothing changes once it is answered or withdrawn.
--   * handoff_event: every step (asked, taken, given back, read by an agent, answered, withdrawn), who and when, no text.
--     Kept a year after the step (PROPOSED P10-PV20), whatever happens to the conversation: it is the record that the
--     call centre did what it says. guide-ai's account adds and reads events, and deletes only expired ones.

CREATE TABLE guide_store.handoff (
  id               uuid PRIMARY KEY,
  conversation_id  uuid NOT NULL UNIQUE REFERENCES guide_store.conversation(id) ON DELETE CASCADE,
  state            text NOT NULL CHECK (state IN ('waiting', 'claimed', 'answered', 'withdrawn')),
  ui_language      text NOT NULL CHECK (ui_language IN ('ar', 'fr', 'en')),
  note             text CHECK (length(note) BETWEEN 1 AND 600),
  requested_at     timestamptz NOT NULL,
  claimed_by       text CHECK (claimed_by ~ '^staff:.{1,249}$'),
  claimed_at       timestamptz,
  answer           text CHECK (length(answer) BETWEEN 1 AND 2000),
  answered_by      text CHECK (answered_by ~ '^staff:.{1,249}$'),
  answered_at      timestamptz,
  withdrawn_at     timestamptz,
  -- Every term is true or false, never null: a comparison with a null would let a row through a CHECK.
  CHECK (
    (state = 'waiting' AND claimed_by IS NULL AND claimed_at IS NULL AND answer IS NULL AND answered_by IS NULL AND answered_at IS NULL
      AND withdrawn_at IS NULL)
    OR (state = 'claimed' AND claimed_by IS NOT NULL AND claimed_at IS NOT NULL AND answer IS NULL AND answered_by IS NULL AND answered_at IS NULL
      AND withdrawn_at IS NULL)
    OR (state = 'answered' AND answer IS NOT NULL AND claimed_by IS NOT NULL AND claimed_at IS NOT NULL AND answered_by IS NOT NULL
      AND answered_at IS NOT NULL AND answered_by = claimed_by AND answered_at >= claimed_at AND withdrawn_at IS NULL)
    OR (state = 'withdrawn' AND answer IS NULL AND answered_by IS NULL AND answered_at IS NULL AND withdrawn_at IS NOT NULL)
  )
);
CREATE INDEX ON guide_store.handoff (state, requested_at, id);

-- Once answered or withdrawn, a hand-off does not change (only the conversation's deletion removes it).
CREATE FUNCTION guide_store.handoff_final() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.state IN ('answered', 'withdrawn') THEN
    RAISE EXCEPTION 'this hand-off is closed (P10-D11)' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.id <> OLD.id OR NEW.conversation_id <> OLD.conversation_id OR NEW.requested_at <> OLD.requested_at
     OR NEW.ui_language <> OLD.ui_language OR NEW.note IS DISTINCT FROM OLD.note THEN
    RAISE EXCEPTION 'what the person asked does not change (P10-D11)' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER handoff_final BEFORE UPDATE ON guide_store.handoff FOR EACH ROW EXECUTE FUNCTION guide_store.handoff_final();

CREATE TABLE guide_store.handoff_event (
  id          uuid PRIMARY KEY,
  handoff_id  uuid NOT NULL,
  action      text NOT NULL CHECK (action IN ('requested', 'claimed', 'released', 'viewed', 'answered', 'withdrawn')),
  at          timestamptz NOT NULL,
  actor       text NOT NULL CHECK (actor = 'person' OR actor ~ '^staff:.{1,249}$'),
  expires_at  timestamptz NOT NULL CHECK (expires_at > at),
  CHECK ((actor = 'person') = (action IN ('requested', 'withdrawn')))
);
CREATE INDEX ON guide_store.handoff_event (handoff_id, at);
CREATE INDEX ON guide_store.handoff_event (expires_at);

GRANT SELECT, INSERT, UPDATE ON guide_store.handoff TO civora_guide_store_app;
GRANT SELECT, INSERT, DELETE ON guide_store.handoff_event TO civora_guide_store_app;
ALTER TABLE guide_store.handoff_event ENABLE ROW LEVEL SECURITY;
CREATE POLICY handoff_event_read ON guide_store.handoff_event FOR SELECT TO civora_guide_store_app USING (true);
CREATE POLICY handoff_event_add ON guide_store.handoff_event FOR INSERT TO civora_guide_store_app WITH CHECK (true);
CREATE POLICY handoff_event_purge ON guide_store.handoff_event FOR DELETE TO civora_guide_store_app USING (expires_at <= now());

-- Down Migration
DROP TABLE guide_store.handoff_event;
DROP TRIGGER handoff_final ON guide_store.handoff;
DROP FUNCTION guide_store.handoff_final();
DROP TABLE guide_store.handoff;
