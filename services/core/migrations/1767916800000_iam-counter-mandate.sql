-- Up Migration
-- Phase 9 week 3 (J3, P9-T1; docs/phase-9/06): a mandate set up at a counter ("assisted mode" of J3). The principal
-- (Hédi) comes to a counter; an agent of an institution with the realm role mandate-agent, after a recent sign-in,
-- checks an identity document in person and compares it with the account as recovery at a counter does (the digest of
-- the national ID number when the account is linked to the eID, otherwise the names on the profile). On a match the
-- mandate is created for the principal, as proposed, exactly as one the principal proposes online: the person they
-- chose accepts it with the one-time invitation code, which the counter hands to the principal on paper.
--
-- PROPOSED anti-abuse step (PV-7; Q9-8 to counsel). The core knows no one's age, so the step is the same for every
-- principal: the officer must state that they spoke with the person alone (seen_alone) and that the person said, in
-- their own words, what the agent may do (read_back). Both are recorded with the officer's name; neither alone creates
-- anything. The principal is told by SMS and e-mail at once (the core sends it, docs/phase-9/06 §3), and every later use
-- is in the mandate's log as before.
--
-- Every attempt is kept for audit: the officer, the institution, the document type and a keyed digest of its number
-- (never the number or the names), the attestations and the outcome. Functions only; no grant on the table.

ALTER TABLE iam.mandate_event DROP CONSTRAINT mandate_event_action_check;
ALTER TABLE iam.mandate_event ADD CONSTRAINT mandate_event_action_check CHECK (
  action IN ('created', 'created-at-counter', 'accepted', 'revoked', 'renounced', 'acted')
  OR action ~ '^(cases|documents|appointments|payments|benefits):(read|submit|manage)$');

CREATE TABLE iam.counter_mandate (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at        timestamptz NOT NULL DEFAULT now(),
  tenant_id         uuid NOT NULL,
  officer_person_id uuid NOT NULL REFERENCES iam.person(id),
  document_type     text NOT NULL CHECK (document_type IN ('cin', 'passport')),
  document_digest   bytea NOT NULL CHECK (length(document_digest) = 32),
  compared          text CHECK (compared IN ('national-id-link', 'names')),
  person_id         uuid REFERENCES iam.person(id) ON DELETE SET NULL,
  mandate_id        uuid REFERENCES iam.mandate(id) ON DELETE SET NULL,
  outcome           text NOT NULL CHECK (outcome IN ('created', 'not-matched', 'limited')),
  seen_alone        boolean NOT NULL,
  read_back         boolean NOT NULL,
  CHECK (outcome <> 'created' OR (seen_alone AND read_back))
);
CREATE INDEX counter_mandate_officer ON iam.counter_mandate (officer_person_id, created_at);
CREATE INDEX counter_mandate_person ON iam.counter_mandate (person_id, created_at) WHERE person_id IS NOT NULL;
COMMENT ON TABLE iam.counter_mandate IS 'Phase 9 week 3 (J3). Mandates set up at a counter: every attempt, for audit (no document number, no name).';
ALTER TABLE iam.counter_mandate ENABLE ROW LEVEL SECURITY;   -- no policy and no grant: functions only

-- Decides and records one attempt. p_subject: the citizens-realm account found by e-mail address (NULL: none).
-- p_document_digest: HMAC of the document number with the cell's identity digest key. p_names_match: the names typed
-- from the document equal the profile's (the core compares). Both attestations must be true (the API refuses before).
-- Limits (PROPOSED, PV-13): an officer, 20 attempts an hour; a principal, 3 mandates set up at a counter in 30 days.
-- The daily quota on mandates (30 a day per principal, R-P3-15) applies too: SQLSTATE 53400.
CREATE FUNCTION iam.counter_create_mandate(p_tenant uuid, p_officer uuid, p_subject text, p_document_type text, p_document_digest bytea,
  p_names_match boolean, p_scopes text[], p_valid_from timestamptz, p_expires_at timestamptz, p_code_digest bytea, p_seen_alone boolean, p_read_back boolean)
RETURNS TABLE (outcome text, mandate_id uuid, person_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, iam AS $$
#variable_conflict use_column
DECLARE
  v_person uuid; v_link bytea; v_compared text; v_outcome text; v_matched boolean := false; v_mandate uuid;
BEGIN
  IF p_document_type NOT IN ('cin', 'passport') THEN RAISE EXCEPTION 'document type: cin or passport' USING ERRCODE = '22023'; END IF;
  IF p_document_digest IS NULL OR length(p_document_digest) <> 32 THEN RAISE EXCEPTION 'document digest: 32 bytes' USING ERRCODE = '22023'; END IF;
  IF p_code_digest IS NULL OR length(p_code_digest) <> 32 THEN RAISE EXCEPTION 'invitation code digest: 32 bytes' USING ERRCODE = '22023'; END IF;
  IF NOT coalesce(p_seen_alone, false) OR NOT coalesce(p_read_back, false) THEN
    RAISE EXCEPTION 'the officer must have seen the person alone and heard them say what the agent may do' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM iam.account a WHERE a.person_id = p_officer AND a.realm = 'staff' AND a.tenant_id = p_tenant AND a.status = 'active';
  IF NOT FOUND THEN RAISE EXCEPTION 'the officer is not active staff of this institution' USING ERRCODE = '42501'; END IF;

  IF p_subject IS NOT NULL THEN
    SELECT a.person_id INTO v_person FROM iam.account a WHERE a.subject = p_subject AND a.realm = 'citizens';
  END IF;
  IF v_person IS NOT NULL AND v_person <> p_officer THEN
    SELECT c.value_digest INTO v_link FROM iam.identity_claim c WHERE c.person_id = v_person AND c.claim_type = 'national-id-link';
    IF v_link IS NOT NULL THEN
      v_compared := 'national-id-link';
      v_matched := p_document_type = 'cin' AND p_document_digest = v_link;
    ELSE
      v_compared := 'names';
      v_matched := coalesce(p_names_match, false);
    END IF;
  END IF;

  IF (SELECT count(*) FROM iam.counter_mandate r WHERE r.officer_person_id = p_officer AND r.created_at > now() - interval '1 hour') >= 20 THEN
    v_outcome := 'limited';
  ELSIF NOT v_matched THEN
    v_outcome := 'not-matched';
  ELSIF (SELECT count(*) FROM iam.counter_mandate r WHERE r.person_id = v_person AND r.outcome = 'created' AND r.created_at > now() - interval '30 days') >= 3 THEN
    v_outcome := 'limited';
  ELSE
    v_outcome := 'created';
    INSERT INTO iam.mandate (principal_id, scopes, status, valid_from, expires_at, invitation_code_digest)
      VALUES (v_person, p_scopes, 'proposed', p_valid_from, p_expires_at, p_code_digest) RETURNING id INTO v_mandate;
    -- The principal is the actor: they agreed in person. The officer is in iam.counter_mandate.
    INSERT INTO iam.mandate_event (mandate_id, actor_id, action) VALUES (v_mandate, v_person, 'created-at-counter');
  END IF;

  DELETE FROM iam.counter_mandate r WHERE r.created_at < now() - interval '400 days';
  INSERT INTO iam.counter_mandate (tenant_id, officer_person_id, document_type, document_digest, compared, person_id, mandate_id, outcome, seen_alone, read_back)
    VALUES (p_tenant, p_officer, p_document_type, p_document_digest, v_compared, v_person, v_mandate, v_outcome, p_seen_alone, p_read_back);
  RETURN QUERY SELECT v_outcome, v_mandate, CASE WHEN v_outcome = 'created' THEN v_person END;
END $$;

REVOKE ALL ON FUNCTION iam.counter_create_mandate(uuid, uuid, text, text, bytea, boolean, text[], timestamptz, timestamptz, bytea, boolean, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION iam.counter_create_mandate(uuid, uuid, text, text, bytea, boolean, text[], timestamptz, timestamptz, bytea, boolean, boolean) TO civora_core_app;

-- Down Migration
DROP FUNCTION iam.counter_create_mandate(uuid, uuid, text, text, bytea, boolean, text[], timestamptz, timestamptz, bytea, boolean, boolean);
DROP TABLE iam.counter_mandate;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM iam.mandate_event WHERE action = 'created-at-counter') THEN
    RAISE EXCEPTION 'mandates were set up at a counter: going below Phase 9 week 3 would lose their creation event' USING ERRCODE = '55000';
  END IF;
END $$;
ALTER TABLE iam.mandate_event DROP CONSTRAINT mandate_event_action_check;
ALTER TABLE iam.mandate_event ADD CONSTRAINT mandate_event_action_check CHECK (
  action IN ('created', 'accepted', 'revoked', 'renounced', 'acted')
  OR action ~ '^(cases|documents|appointments|payments|benefits):(read|submit|manage)$');
