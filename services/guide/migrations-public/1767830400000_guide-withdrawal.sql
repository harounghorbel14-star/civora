-- Up Migration
-- Phase 10, work package 8b (doc phase-10/09): withdrawing a corpus source from the admin console (doc 02 §7). A withdrawn
-- source is not searched and not cited; its passages stay, so that registering or reindexing it again (an editor's
-- action) brings it back. Who withdrew it, when and why are kept with it, and cleared when it comes back.

ALTER TABLE guide.source
  ADD COLUMN withdrawn_by       text CHECK (length(withdrawn_by) BETWEEN 1 AND 255),
  ADD COLUMN withdrawn_at       timestamptz,
  ADD COLUMN withdrawal_reason  text CHECK (length(withdrawal_reason) BETWEEN 3 AND 300),
  ADD CONSTRAINT source_withdrawal_recorded CHECK (
    (status = 'withdrawn') = (withdrawn_at IS NOT NULL)
    AND (withdrawn_at IS NULL) = (withdrawn_by IS NULL)
    AND (withdrawn_at IS NULL) = (withdrawal_reason IS NULL));

-- Down Migration
ALTER TABLE guide.source DROP CONSTRAINT source_withdrawal_recorded,
  DROP COLUMN withdrawal_reason, DROP COLUMN withdrawn_at, DROP COLUMN withdrawn_by;
