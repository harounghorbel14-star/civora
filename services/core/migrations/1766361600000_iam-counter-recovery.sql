-- Up Migration
-- Phase 6 week 9 (Phase 3 carry-over R2; doc phase-3/12 §1, doc phase-6/08): account recovery at a counter. An agent of
-- an institution (realm role recovery-agent, a recent sign-in with a security key) checks an identity document in
-- person. The core compares it with what the account holds: the digest of the national ID number when the account is
-- linked to the national eID, otherwise the names on the profile. Nothing to compare is no match. A recovered account
-- gets a fresh activation link at its own e-mail address, so the person also needs that mailbox.
-- Every attempt is kept for audit: the agent, the institution, the document type and a keyed digest of its number
-- (never the number). Functions only; no grant on the table.

CREATE TABLE iam.counter_recovery (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at       timestamptz NOT NULL DEFAULT now(),
  tenant_id        uuid NOT NULL,
  agent_person_id  uuid NOT NULL REFERENCES iam.person(id),
  document_type    text NOT NULL CHECK (document_type IN ('cin', 'passport')),
  document_digest  bytea NOT NULL CHECK (length(document_digest) = 32),
  compared         text CHECK (compared IN ('national-id-link', 'names')),       -- what the document was compared with
  person_id        uuid REFERENCES iam.person(id) ON DELETE SET NULL,          -- the account's person, when an account was found
  outcome          text NOT NULL CHECK (outcome IN ('recovered', 'not-matched', 'limited'))
);
CREATE INDEX counter_recovery_agent ON iam.counter_recovery (agent_person_id, created_at);
CREATE INDEX counter_recovery_person ON iam.counter_recovery (person_id, created_at) WHERE person_id IS NOT NULL;
COMMENT ON TABLE iam.counter_recovery IS 'R2. Account recovery at a counter: every attempt, for audit (no document number, no name).';
ALTER TABLE iam.counter_recovery ENABLE ROW LEVEL SECURITY;   -- no policy and no grant: functions only

-- Decides and records one attempt. p_subject: the citizens-realm account found by e-mail address (NULL: none).
-- p_document_digest: HMAC of the document number with the cell's identity digest key, the same digest as an identity
-- link for a national ID card. p_names_match: the names typed from the document equal the profile's (the core compares).
-- Limits: an agent, 10 attempts an hour; a person, 3 recoveries in 24 hours, counting the eID path (R1) too.
CREATE FUNCTION iam.counter_recover(p_tenant uuid, p_agent uuid, p_subject text, p_document_type text, p_document_digest bytea, p_names_match boolean)
RETURNS TABLE (outcome text, subject text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, iam AS $$
#variable_conflict use_column
DECLARE
  v_person uuid; v_link bytea; v_compared text; v_outcome text; v_matched boolean := false;
BEGIN
  IF p_document_type NOT IN ('cin', 'passport') THEN RAISE EXCEPTION 'document type: cin or passport' USING ERRCODE = '22023'; END IF;
  IF p_document_digest IS NULL OR length(p_document_digest) <> 32 THEN RAISE EXCEPTION 'document digest: 32 bytes' USING ERRCODE = '22023'; END IF;
  PERFORM 1 FROM iam.account a WHERE a.person_id = p_agent AND a.realm = 'staff';
  IF NOT FOUND THEN RAISE EXCEPTION 'the agent is not staff' USING ERRCODE = '42501'; END IF;

  IF p_subject IS NOT NULL THEN
    SELECT a.person_id INTO v_person FROM iam.account a WHERE a.subject = p_subject AND a.realm = 'citizens';
  END IF;
  IF v_person IS NOT NULL THEN
    SELECT c.value_digest INTO v_link FROM iam.identity_claim c WHERE c.person_id = v_person AND c.claim_type = 'national-id-link';
    IF v_link IS NOT NULL THEN
      -- A linked account is compared with its linked national ID only: a passport or the names are not enough.
      v_compared := 'national-id-link';
      v_matched := p_document_type = 'cin' AND p_document_digest = v_link;
    ELSE
      v_compared := 'names';
      v_matched := coalesce(p_names_match, false);
    END IF;
  END IF;

  IF (SELECT count(*) FROM iam.counter_recovery r WHERE r.agent_person_id = p_agent AND r.created_at > now() - interval '1 hour') >= 10 THEN
    v_outcome := 'limited';
  ELSIF NOT v_matched THEN
    v_outcome := 'not-matched';
  ELSIF (SELECT count(*) FROM iam.counter_recovery r WHERE r.person_id = v_person AND r.outcome = 'recovered' AND r.created_at > now() - interval '24 hours')
      + (SELECT count(*) FROM iam.recovery_attempt r WHERE r.person_id = v_person AND r.created_at > now() - interval '24 hours') >= 3 THEN
    v_outcome := 'limited';
  ELSE
    v_outcome := 'recovered';
  END IF;

  DELETE FROM iam.counter_recovery r WHERE r.created_at < now() - interval '400 days';
  INSERT INTO iam.counter_recovery (tenant_id, agent_person_id, document_type, document_digest, compared, person_id, outcome)
    VALUES (p_tenant, p_agent, p_document_type, p_document_digest, v_compared, v_person, v_outcome);
  RETURN QUERY SELECT v_outcome, CASE WHEN v_outcome = 'recovered' THEN p_subject END;
END $$;

REVOKE ALL ON FUNCTION iam.counter_recover(uuid, uuid, text, text, bytea, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION iam.counter_recover(uuid, uuid, text, text, bytea, boolean) TO civora_core_app;

-- Down Migration
DROP FUNCTION iam.counter_recover(uuid, uuid, text, text, bytea, boolean);
DROP TABLE iam.counter_recovery;
