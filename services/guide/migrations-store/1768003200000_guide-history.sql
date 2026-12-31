-- Up Migration
-- Phase 10, work package 10a (10b's P10-D8, P10-DB6; doc phase-10/13): the opt-in history of a signed-in person.
--   * A person row exists only while that person has the history on: turning it on creates it, turning it off deletes
--     it, and with it every conversation it owns (their messages and feedback go with them). Nothing is kept "off".
--   * The subject is the Guide client's pairwise subject from the citizens realm (doc 13 §2): it cannot be joined with
--     the core's identifiers without Keycloak's salt. Never a name, a national id or an e-mail address.
--   * An owned conversation, and each of its messages, expires after the history period (90 days, PROPOSED P10-PV17)
--     instead of 30; the person row expires with the last conversation it owns, or the period after turning it on.
--   * A conversation is still reached with its secret for new messages; the person reads and deletes their own through
--     guide-ai's /v1/guide/me routes, which always filter on the owner.

CREATE TABLE guide_store.person (
  subject       text PRIMARY KEY CHECK (subject ~ '^[A-Za-z0-9._:@-]{1,255}$'),
  history_since timestamptz NOT NULL,
  expires_at    timestamptz NOT NULL CHECK (expires_at > history_since)
);
CREATE INDEX ON guide_store.person (expires_at);
COMMENT ON TABLE guide_store.person IS 'guide-ai (10b, P10-D8): people who turned the history on. Pairwise subject only; deleted when they turn it off. T2.';

ALTER TABLE guide_store.conversation ADD COLUMN owner text REFERENCES guide_store.person(subject) ON DELETE CASCADE;
CREATE INDEX ON guide_store.conversation (owner, created_at DESC) WHERE owner IS NOT NULL;

GRANT SELECT, INSERT, UPDATE, DELETE ON guide_store.person TO civora_guide_store_app;

-- Down Migration
ALTER TABLE guide_store.conversation DROP COLUMN owner;
DROP TABLE guide_store.person;
