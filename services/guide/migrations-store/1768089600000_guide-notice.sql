-- Up Migration
-- Phase 10, work package 10b (P10-D9; doc phase-10/14): an explained notice, kept only in a signed-in person's history.
--   * guide-ai stores nothing of a notice it explains, not even in the 30-day quality log of anonymous questions. A
--     notice is kept only when the person asks, signed in with the history on: then the notice after the cell's notice
--     redactor (never as pasted) and its explanation are one message of a conversation they own, and go with it (90
--     days, PROPOSED P10-PV17; deleted when they delete it or turn the history off).
--   * The database refuses a notice in a conversation nobody owns: the rule holds whatever the code does.

ALTER TABLE guide_store.message ADD COLUMN kind text NOT NULL DEFAULT 'question' CHECK (kind IN ('question', 'notice'));
ALTER TABLE guide_store.message DROP CONSTRAINT message_question_check;
ALTER TABLE guide_store.message ADD CONSTRAINT message_question_check
  CHECK (length(question) BETWEEN 1 AND CASE kind WHEN 'notice' THEN 6000 ELSE 1200 END);

CREATE FUNCTION guide_store.notice_only_in_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind = 'notice' AND NOT EXISTS (
    SELECT 1 FROM guide_store.conversation c WHERE c.id = NEW.conversation_id AND c.owner IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'a notice is kept only in a person''s history (P10-D9)' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER notice_only_in_history BEFORE INSERT OR UPDATE OF kind, conversation_id ON guide_store.message
  FOR EACH ROW EXECUTE FUNCTION guide_store.notice_only_in_history();
-- An owned conversation that holds a notice cannot be given away to nobody.
CREATE FUNCTION guide_store.notice_keeps_owner() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.owner IS NULL AND EXISTS (SELECT 1 FROM guide_store.message m WHERE m.conversation_id = NEW.id AND m.kind = 'notice') THEN
    RAISE EXCEPTION 'a notice is kept only in a person''s history (P10-D9)' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER notice_keeps_owner BEFORE UPDATE OF owner ON guide_store.conversation
  FOR EACH ROW EXECUTE FUNCTION guide_store.notice_keeps_owner();

-- Down Migration
DROP TRIGGER notice_keeps_owner ON guide_store.conversation;
DROP FUNCTION guide_store.notice_keeps_owner();
DROP TRIGGER notice_only_in_history ON guide_store.message;
DROP FUNCTION guide_store.notice_only_in_history();
DELETE FROM guide_store.message WHERE kind = 'notice';
ALTER TABLE guide_store.message DROP CONSTRAINT message_question_check;
ALTER TABLE guide_store.message ADD CONSTRAINT message_question_check CHECK (length(question) BETWEEN 1 AND 1200);
ALTER TABLE guide_store.message DROP COLUMN kind;
