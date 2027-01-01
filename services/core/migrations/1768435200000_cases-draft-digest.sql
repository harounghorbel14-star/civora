-- Up Migration
-- Phase 10 work package 13 (S10-13): the digest of an assistant's proposal stays in the case's history for good, after
-- the values themselves are deleted. A plain digest of an identity number and a name can be found again by trying every
-- number. From here on, 32 random bytes go into the digest and are deleted with the values: while the proposal waits,
-- the digest proves what was proposed; afterwards it says nothing about it.
ALTER TABLE cases.draft_request ADD COLUMN proposal_salt bytea CHECK (length(proposal_salt) = 32),
  ADD CONSTRAINT draft_salt_goes_with_the_values CHECK (proposal_salt IS NULL OR proposal IS NOT NULL);
COMMENT ON COLUMN cases.draft_request.proposal_salt IS 'Random bytes in proposal_sha256 = sha256(salt || proposal as text). Deleted with the proposal (S10-13).';

-- Changes one place in a function of the drafts' migration, and fails if that place is not there exactly as often as said.
CREATE FUNCTION cases.replace_in(p_function regprocedure, p_from text, p_to text, p_times integer) RETURNS void
  LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  v_def text := pg_get_functiondef(p_function);
BEGIN
  IF (length(v_def) - length(replace(v_def, p_from, ''))) / length(p_from) <> p_times THEN RAISE EXCEPTION '%: % was not found % time(s)', p_function, p_from, p_times; END IF;
  EXECUTE replace(v_def, p_from, p_to);
END $$;
SELECT cases.replace_in('cases.agent_act(uuid, text, uuid, text, jsonb, text)', 'v_sha   bytea;',
  'v_sha   bytea;' || E'\n  v_salt  bytea := uuid_send(gen_random_uuid()) || uuid_send(gen_random_uuid());', 1);
SELECT cases.replace_in('cases.agent_act(uuid, text, uuid, text, jsonb, text)', 'sha256(convert_to(p_proposal::text, ''UTF8''))', 'sha256(v_salt || convert_to(p_proposal::text, ''UTF8''))', 1);
SELECT cases.replace_in('cases.agent_act(uuid, text, uuid, text, jsonb, text)', 'proposal_sha256 = v_sha', 'proposal_sha256 = v_sha, proposal_salt = v_salt', 1);
SELECT cases.replace_in('cases.request_draft(uuid, uuid, text)', 'proposal = NULL', 'proposal_salt = NULL, proposal = NULL', 1);
SELECT cases.replace_in('cases.review_draft(uuid, uuid, text, jsonb)', 'proposal = NULL', 'proposal_salt = NULL, proposal = NULL', 1);
SELECT cases.replace_in('cases.lapse_drafts(integer)', 'proposal = NULL', 'proposal_salt = NULL, proposal = NULL', 1);
DROP FUNCTION cases.replace_in(regprocedure, text, text, integer);

-- Down Migration
DO $$
DECLARE
  v_f text;
BEGIN
  FOREACH v_f IN ARRAY ARRAY['cases.request_draft(uuid, uuid, text)', 'cases.review_draft(uuid, uuid, text, jsonb)', 'cases.lapse_drafts(integer)'] LOOP
    EXECUTE replace(pg_get_functiondef(v_f::regprocedure), 'proposal_salt = NULL, ', '');
  END LOOP;
  EXECUTE replace(replace(replace(pg_get_functiondef('cases.agent_act(uuid, text, uuid, text, jsonb, text)'::regprocedure), ', proposal_salt = v_salt', ''),
    'sha256(v_salt || ', 'sha256('), E'\n  v_salt  bytea := uuid_send(gen_random_uuid()) || uuid_send(gen_random_uuid());', '');
END $$;
ALTER TABLE cases.draft_request DROP COLUMN proposal_salt;
