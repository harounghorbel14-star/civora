-- Up Migration
-- Review of PR #35 (doc phase-6/10 §2, findings CR-2 to CR-4): the account-recovery limits now hold.
--  * Under concurrency. iam.counter_recover counted the attempts and then inserted its own, with no lock, so parallel
--    requests all saw the same count and all got past the limits (an agent: 10 attempts an hour; a person: 3
--    recoveries in 24 hours). Each attempt now takes a transaction lock on the agent, then on the person once found,
--    before counting. Every caller takes them in that order, so they cannot deadlock.
--  * Across both paths. The person limit is stated for both paths together (doc phase-6/08 §4). The eID path
--    (iam.finish_recovery, Phase 3) counted only its own recoveries, so 3 at a counter left 3 more by eID. Both paths
--    now take the same person lock and count both kinds of recovery.
--  * In the audit table. When the Keycloak reset after a recovery finds no account, the attempt was left as
--    "recovered" and counted towards the person's limit. iam.counter_recovery_unavailable marks it.

ALTER TABLE iam.counter_recovery DROP CONSTRAINT counter_recovery_outcome_check;
ALTER TABLE iam.counter_recovery ADD CONSTRAINT counter_recovery_outcome_check
  CHECK (outcome IN ('recovered', 'not-matched', 'limited', 'account-unavailable'));

-- The person's recoveries in the last 24 hours, by either path. Internal: no grant.
CREATE FUNCTION iam.recoveries_in_day(p_person uuid) RETURNS bigint
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, iam AS $$
  SELECT (SELECT count(*) FROM iam.counter_recovery r WHERE r.person_id = p_person AND r.outcome = 'recovered' AND r.created_at > now() - interval '24 hours')
       + (SELECT count(*) FROM iam.recovery_attempt r WHERE r.person_id = p_person AND r.outcome = 'recovered' AND r.created_at > now() - interval '24 hours') $$;
REVOKE ALL ON FUNCTION iam.recoveries_in_day(uuid) FROM PUBLIC;

-- The same lock for a person on both paths. Internal: no grant.
CREATE FUNCTION iam.lock_recovery_person(p_person uuid) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, iam AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('iam.recovery.person:' || p_person::text, 0));
END $$;
REVOKE ALL ON FUNCTION iam.lock_recovery_person(uuid) FROM PUBLIC;

-- The attempt's id is returned too, so that a reset that finds no account can be recorded against it.
DROP FUNCTION iam.counter_recover(uuid, uuid, text, text, bytea, boolean);
CREATE FUNCTION iam.counter_recover(p_tenant uuid, p_agent uuid, p_subject text, p_document_type text, p_document_digest bytea, p_names_match boolean)
RETURNS TABLE (outcome text, subject text, attempt uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, iam AS $$
#variable_conflict use_column
DECLARE
  v_person uuid; v_link bytea; v_compared text; v_outcome text; v_matched boolean := false; v_id uuid;
BEGIN
  IF p_document_type NOT IN ('cin', 'passport') THEN RAISE EXCEPTION 'document type: cin or passport' USING ERRCODE = '22023'; END IF;
  IF p_document_digest IS NULL OR length(p_document_digest) <> 32 THEN RAISE EXCEPTION 'document digest: 32 bytes' USING ERRCODE = '22023'; END IF;
  PERFORM 1 FROM iam.account a WHERE a.person_id = p_agent AND a.realm = 'staff';
  IF NOT FOUND THEN RAISE EXCEPTION 'the agent is not staff' USING ERRCODE = '42501'; END IF;
  -- One attempt of this agent at a time: the count below sees every earlier attempt (held until commit).
  PERFORM pg_advisory_xact_lock(hashtextextended('iam.counter_recovery.agent:' || p_agent::text, 0));

  IF p_subject IS NOT NULL THEN
    SELECT a.person_id INTO v_person FROM iam.account a WHERE a.subject = p_subject AND a.realm = 'citizens';
  END IF;
  IF v_person IS NOT NULL THEN
    -- One recovery of this person at a time, on either path.
    PERFORM iam.lock_recovery_person(v_person);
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
  ELSIF iam.recoveries_in_day(v_person) >= 3 THEN
    v_outcome := 'limited';
  ELSE
    v_outcome := 'recovered';
  END IF;

  DELETE FROM iam.counter_recovery r WHERE r.created_at < now() - interval '400 days';
  INSERT INTO iam.counter_recovery (tenant_id, agent_person_id, document_type, document_digest, compared, person_id, outcome)
    VALUES (p_tenant, p_agent, p_document_type, p_document_digest, v_compared, v_person, v_outcome) RETURNING id INTO v_id;
  RETURN QUERY SELECT v_outcome, CASE WHEN v_outcome = 'recovered' THEN p_subject END, v_id;
END $$;
REVOKE ALL ON FUNCTION iam.counter_recover(uuid, uuid, text, text, bytea, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION iam.counter_recover(uuid, uuid, text, text, bytea, boolean) TO civora_core_app;

-- The reset after a recovery found no account: the attempt did not recover anything and no longer counts towards the
-- person's limit. Only the same agent, only a recovered attempt, only within 10 minutes.
CREATE FUNCTION iam.counter_recovery_unavailable(p_attempt uuid, p_agent uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, iam AS $$
BEGIN
  UPDATE iam.counter_recovery r SET outcome = 'account-unavailable'
   WHERE r.id = p_attempt AND r.agent_person_id = p_agent AND r.outcome = 'recovered' AND r.created_at > now() - interval '10 minutes';
  RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION iam.counter_recovery_unavailable(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION iam.counter_recovery_unavailable(uuid, uuid) TO civora_core_app;

-- The eID path: the same person lock, and recoveries at a counter count too.
CREATE OR REPLACE FUNCTION iam.finish_recovery(p_id uuid, p_digest bytea, p_loa text)
RETURNS TABLE (outcome text, person_id uuid, subject text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, iam AS $$
#variable_conflict use_column
DECLARE
  v_person uuid; v_claim_loa text; v_subject text; v_outcome text;
  rank CONSTANT jsonb := '{"low": 1, "substantial": 2, "high": 3}';
BEGIN
  PERFORM 1 FROM iam.recovery_attempt
   WHERE id = p_id AND claimed_at > now() - interval '5 minutes' AND outcome IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'no such claimed recovery attempt' USING ERRCODE = 'P0002'; END IF;
  IF p_digest IS NULL THEN
    v_outcome := 'rejected';
  ELSE
    SELECT c.person_id, c.loa INTO v_person, v_claim_loa FROM iam.identity_claim c
     WHERE c.claim_type = 'national-id-link' AND c.value_digest = p_digest;
    SELECT a.subject INTO v_subject FROM iam.account a WHERE a.person_id = v_person AND a.realm = 'citizens';
    IF v_person IS NULL OR v_subject IS NULL THEN
      v_outcome := 'no-account';
    ELSIF coalesce((rank ->> p_loa)::int, 0) < greatest((rank ->> v_claim_loa)::int, 2) THEN
      v_outcome := 'level-too-low';
    ELSE
      PERFORM iam.lock_recovery_person(v_person);
      IF iam.recoveries_in_day(v_person) >= 3 THEN
        v_outcome := 'limited';
      ELSE
        v_outcome := 'recovered';
      END IF;
    END IF;
  END IF;
  UPDATE iam.recovery_attempt r SET outcome = v_outcome, person_id = CASE WHEN v_outcome = 'recovered' THEN v_person END WHERE r.id = p_id;
  RETURN QUERY SELECT v_outcome, CASE WHEN v_outcome = 'recovered' THEN v_person END, CASE WHEN v_outcome = 'recovered' THEN v_subject END;
END $$;

-- Down Migration
CREATE OR REPLACE FUNCTION iam.finish_recovery(p_id uuid, p_digest bytea, p_loa text)
RETURNS TABLE (outcome text, person_id uuid, subject text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, iam AS $$
#variable_conflict use_column
DECLARE
  v_person uuid; v_claim_loa text; v_subject text; v_outcome text;
  rank CONSTANT jsonb := '{"low": 1, "substantial": 2, "high": 3}';
BEGIN
  PERFORM 1 FROM iam.recovery_attempt
   WHERE id = p_id AND claimed_at > now() - interval '5 minutes' AND outcome IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'no such claimed recovery attempt' USING ERRCODE = 'P0002'; END IF;
  IF p_digest IS NULL THEN
    v_outcome := 'rejected';
  ELSE
    SELECT c.person_id, c.loa INTO v_person, v_claim_loa FROM iam.identity_claim c
     WHERE c.claim_type = 'national-id-link' AND c.value_digest = p_digest;
    SELECT a.subject INTO v_subject FROM iam.account a WHERE a.person_id = v_person AND a.realm = 'citizens';
    IF v_person IS NULL OR v_subject IS NULL THEN
      v_outcome := 'no-account';
    ELSIF coalesce((rank ->> p_loa)::int, 0) < greatest((rank ->> v_claim_loa)::int, 2) THEN
      v_outcome := 'level-too-low';
    ELSIF (SELECT count(*) FROM iam.recovery_attempt r WHERE r.person_id = v_person AND r.created_at > now() - interval '24 hours') >= 3 THEN
      v_outcome := 'limited';
    ELSE
      v_outcome := 'recovered';
    END IF;
  END IF;
  UPDATE iam.recovery_attempt r SET outcome = v_outcome, person_id = CASE WHEN v_outcome = 'recovered' THEN v_person END WHERE r.id = p_id;
  RETURN QUERY SELECT v_outcome, CASE WHEN v_outcome = 'recovered' THEN v_person END, CASE WHEN v_outcome = 'recovered' THEN v_subject END;
END $$;

DROP FUNCTION iam.counter_recovery_unavailable(uuid, uuid);
DROP FUNCTION iam.counter_recover(uuid, uuid, text, text, bytea, boolean);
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

DROP FUNCTION iam.lock_recovery_person(uuid);
DROP FUNCTION iam.recoveries_in_day(uuid);
UPDATE iam.counter_recovery SET outcome = 'recovered' WHERE outcome = 'account-unavailable';
ALTER TABLE iam.counter_recovery DROP CONSTRAINT counter_recovery_outcome_check;
ALTER TABLE iam.counter_recovery ADD CONSTRAINT counter_recovery_outcome_check CHECK (outcome IN ('recovered', 'not-matched', 'limited'));
