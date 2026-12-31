-- Up Migration
-- Phase 10, work package 8b (doc phase-10/09): the admin console's review queue and the staff tokens it uses.
--   * feedback under review: who looked at it (the staff member's subject in the staff realm), when, and a short note
--     (redacted like a person's comment). A review never changes what the person wrote or what the Guide answered;
--   * a DPoP proof is used once (RFC 9449): its identifier is kept two minutes, as a SHA-256 only.

ALTER TABLE guide_store.feedback
  ADD COLUMN reviewed_by  text CHECK (length(reviewed_by) BETWEEN 1 AND 255),
  ADD COLUMN reviewed_at  timestamptz,
  ADD COLUMN review_note  text CHECK (length(review_note) BETWEEN 1 AND 600),
  ADD CONSTRAINT feedback_review_recorded CHECK ((review = 'new') = (reviewed_at IS NULL) AND (reviewed_at IS NULL) = (reviewed_by IS NULL)),
  ADD CONSTRAINT feedback_note_needs_review CHECK (review_note IS NULL OR reviewed_at IS NOT NULL);
CREATE INDEX feedback_queue ON guide_store.feedback (review, created_at DESC);

CREATE TABLE guide_store.dpop_jti (
  digest      bytea PRIMARY KEY CHECK (length(digest) = 32),
  expires_at  timestamptz NOT NULL
);
CREATE INDEX ON guide_store.dpop_jti (expires_at);

GRANT SELECT, INSERT, DELETE ON guide_store.dpop_jti TO civora_guide_store_app;

-- Down Migration
DROP TABLE guide_store.dpop_jti;
DROP INDEX guide_store.feedback_queue;
ALTER TABLE guide_store.feedback DROP CONSTRAINT feedback_note_needs_review, DROP CONSTRAINT feedback_review_recorded,
  DROP COLUMN review_note, DROP COLUMN reviewed_at, DROP COLUMN reviewed_by;
