-- Up Migration
-- Phase 9 week 4 (P9-SEC1, "minors' data protections (parental mandate)"; docs/phase-9/07). PROPOSED DEFAULTS until
-- counsel answers Q9-1 (PV-8, PV-16 to PV-19). Synthetic data only: no real minor's data may be processed before Q9-1.
--
-- 1. A legal basis on every mandate: voluntary (Phase 3, the principal chose the agent), parental or guardianship.
--    Phase 0 doc 09 designed it. Voluntary mandates keep their 366-day limit; the two others end at the minor's
--    majority (at most 18 years ahead), are active at once and carry no invitation code (a minor cannot accept or
--    propose anything; the parent is the agent).
-- 2. A minor is a person with no account and almost nothing else: iam.minor keeps a keyed digest of the number of the
--    document the counter saw (a birth certificate) so that the second parent finds the same person, and the date of
--    majority, which is the mandate's end. No name, no date of birth, no contact. Row security with no policy and no
--    grant: functions only.
-- 3. iam.counter_grant_minor_mandate: an agent of an institution (realm role mandate-agent, recent sign-in) checks the
--    parent's identity document and, for parental, a birth certificate naming the parent (for guardianship, the court
--    decision), and records the mandate. At most two open parental or guardianship mandates per minor; one per parent.
-- 4. iam.counter_revoke_mandates: J3's "he can revoke the mandate at the counter". The principal, present with their
--    identity document, has one mandate (by its number) or all the mandates they gave revoked. Event revoked-at-counter.
-- Every attempt of both goes to iam.counter_mandate (week 3) with its kind; the same officer limit (20 an hour).

ALTER TABLE iam.mandate ADD COLUMN legal_basis text NOT NULL DEFAULT 'voluntary'
  CONSTRAINT mandate_legal_basis CHECK (legal_basis IN ('voluntary', 'parental', 'guardianship'));
DO $$ DECLARE v text; BEGIN
  SELECT conname INTO v FROM pg_constraint
   WHERE conrelid = 'iam.mandate'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%366 days%';
  EXECUTE format('ALTER TABLE iam.mandate DROP CONSTRAINT %I', v);
END $$;
ALTER TABLE iam.mandate ADD CONSTRAINT mandate_duration CHECK (expires_at > valid_from AND (
  (legal_basis = 'voluntary' AND expires_at <= valid_from + interval '366 days')
  OR (legal_basis <> 'voluntary' AND expires_at <= valid_from + interval '18 years 1 day')));
-- Finding (Phase 3 constraint): CHECK ((status = 'proposed') = (agent_id IS NULL)) made a proposed mandate impossible to
-- revoke (revoked with no agent broke it), so iam.revoke_mandate failed on one not yet accepted, and so would the
-- counter. The rule meant: proposed has no agent; active has one. Revoked may have either.
DO $$ DECLARE v text; BEGIN
  SELECT conname INTO v FROM pg_constraint
   WHERE conrelid = 'iam.mandate'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%(status = ''proposed''::text) = (agent_id IS NULL)%';
  EXECUTE format('ALTER TABLE iam.mandate DROP CONSTRAINT %I', v);
END $$;
ALTER TABLE iam.mandate ADD CONSTRAINT mandate_agent_by_status CHECK (
  (status <> 'proposed' OR agent_id IS NULL) AND (status <> 'active' OR agent_id IS NOT NULL));
ALTER TABLE iam.mandate ADD CONSTRAINT mandate_minor_active CHECK (
  legal_basis = 'voluntary' OR (status <> 'proposed' AND invitation_code_digest IS NULL));
COMMENT ON COLUMN iam.mandate.legal_basis IS 'Phase 9 week 4: voluntary (Phase 3), parental or guardianship (a minor''s, set at a counter; PROPOSED until Q9-1).';

CREATE TABLE iam.minor (
  person_id       uuid PRIMARY KEY REFERENCES iam.person(id) ON DELETE CASCADE,
  document_digest bytea NOT NULL UNIQUE CHECK (length(document_digest) = 32),
  majority_on     date NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE iam.minor IS 'Phase 9 week 4 (P9-SEC1). A minor known only through a parental or guardianship mandate: a keyed digest of the document number and the date of majority. No name, no date of birth.';
ALTER TABLE iam.minor ENABLE ROW LEVEL SECURITY;   -- no policy and no grant: functions only

ALTER TABLE iam.mandate_event DROP CONSTRAINT mandate_event_action_check;
ALTER TABLE iam.mandate_event ADD CONSTRAINT mandate_event_action_check CHECK (
  action IN ('created', 'created-at-counter', 'granted-at-counter', 'accepted', 'revoked', 'revoked-at-counter', 'renounced', 'acted')
  OR action ~ '^(cases|documents|appointments|payments|benefits):(read|submit|manage)$');

ALTER TABLE iam.counter_mandate ADD COLUMN kind text NOT NULL DEFAULT 'voluntary'
  CONSTRAINT counter_mandate_kind CHECK (kind IN ('voluntary', 'parental', 'guardianship', 'revocation'));
ALTER TABLE iam.counter_mandate ADD COLUMN link_checked boolean;
ALTER TABLE iam.counter_mandate ADD COLUMN revoked_count integer CHECK (revoked_count IS NULL OR revoked_count >= 0);
ALTER TABLE iam.counter_mandate DROP CONSTRAINT counter_mandate_outcome_check;
ALTER TABLE iam.counter_mandate ADD CONSTRAINT counter_mandate_outcome_check
  CHECK (outcome IN ('created', 'not-matched', 'limited', 'granted', 'exists', 'revoked', 'nothing-open'));
ALTER TABLE iam.counter_mandate ADD CONSTRAINT counter_mandate_granted CHECK (outcome <> 'granted' OR coalesce(link_checked, false));

-- The parent's account matches the document the officer typed (as week 3): national ID digest when linked, else names.
CREATE FUNCTION iam.counter_match(p_officer uuid, p_subject text, p_document_type text, p_document_digest bytea, p_names_match boolean,
  OUT person_id uuid, OUT compared text, OUT matched boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, iam AS $$
#variable_conflict use_variable
DECLARE v_link bytea;
BEGIN
  matched := false;
  IF p_subject IS NOT NULL THEN
    SELECT a.person_id INTO person_id FROM iam.account a WHERE a.subject = p_subject AND a.realm = 'citizens';
  END IF;
  IF person_id IS NULL OR person_id = p_officer THEN person_id := NULL; RETURN; END IF;
  SELECT c.value_digest INTO v_link FROM iam.identity_claim c WHERE c.person_id = counter_match.person_id AND c.claim_type = 'national-id-link';
  IF v_link IS NOT NULL THEN
    compared := 'national-id-link';
    matched := p_document_type = 'cin' AND p_document_digest = v_link;
  ELSE
    compared := 'names';
    matched := coalesce(p_names_match, false);
  END IF;
END $$;

CREATE FUNCTION iam.counter_officer_check(p_tenant uuid, p_officer uuid, p_document_type text, p_document_digest bytea) RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, iam AS $$
BEGIN
  IF p_document_type NOT IN ('cin', 'passport') THEN RAISE EXCEPTION 'document type: cin or passport' USING ERRCODE = '22023'; END IF;
  IF p_document_digest IS NULL OR length(p_document_digest) <> 32 THEN RAISE EXCEPTION 'document digest: 32 bytes' USING ERRCODE = '22023'; END IF;
  PERFORM 1 FROM iam.account a WHERE a.person_id = p_officer AND a.realm = 'staff' AND a.tenant_id = p_tenant AND a.status = 'active';
  IF NOT FOUND THEN RAISE EXCEPTION 'the officer is not active staff of this institution' USING ERRCODE = '42501'; END IF;
END $$;

-- A parental or guardianship mandate for a minor (PROPOSED, PV-8). p_subject, p_document_*, p_names_match: the parent
-- (or guardian), compared as at week 3. p_minor_digest: keyed digest of the minor's document number. p_majority_on:
-- the date of majority the core computed from the date of birth on that document (which is not stored).
-- p_link_checked: the officer saw a document that names this parent (birth certificate) or this guardian (decision).
CREATE FUNCTION iam.counter_grant_minor_mandate(p_tenant uuid, p_officer uuid, p_subject text, p_document_type text, p_document_digest bytea,
  p_names_match boolean, p_basis text, p_minor_digest bytea, p_majority_on date, p_link_checked boolean, p_scopes text[])
RETURNS TABLE (outcome text, mandate_id uuid, agent_id uuid, other_agents uuid[])
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, iam AS $$
#variable_conflict use_column
DECLARE
  v_m record; v_outcome text; v_minor uuid; v_majority date; v_mandate uuid; v_others uuid[] := '{}';
BEGIN
  PERFORM iam.counter_officer_check(p_tenant, p_officer, p_document_type, p_document_digest);
  IF p_basis NOT IN ('parental', 'guardianship') THEN RAISE EXCEPTION 'basis: parental or guardianship' USING ERRCODE = '22023'; END IF;
  IF p_minor_digest IS NULL OR length(p_minor_digest) <> 32 THEN RAISE EXCEPTION 'minor document digest: 32 bytes' USING ERRCODE = '22023'; END IF;
  IF NOT coalesce(p_link_checked, false) THEN
    RAISE EXCEPTION 'the officer must have checked a document naming this parent or guardian' USING ERRCODE = '22023';
  END IF;
  IF p_majority_on IS NULL OR p_majority_on <= (now() AT TIME ZONE 'Africa/Tunis')::date
     OR p_majority_on > ((now() AT TIME ZONE 'Africa/Tunis')::date + interval '18 years')::date THEN
    RAISE EXCEPTION 'majority: a minor only (majority after today, at most 18 years ahead)' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_m FROM iam.counter_match(p_officer, p_subject, p_document_type, p_document_digest, p_names_match);

  IF (SELECT count(*) FROM iam.counter_mandate r WHERE r.officer_person_id = p_officer AND r.created_at > now() - interval '1 hour') >= 20 THEN
    v_outcome := 'limited';
  ELSIF NOT v_m.matched THEN
    v_outcome := 'not-matched';
  ELSE
    SELECT n.person_id, n.majority_on INTO v_minor, v_majority FROM iam.minor n WHERE n.document_digest = p_minor_digest FOR UPDATE;
    IF v_minor IS NOT NULL AND v_majority <> p_majority_on THEN
      v_outcome := 'not-matched';                                  -- the same document with another date of birth
    ELSIF v_minor IS NOT NULL AND EXISTS (SELECT 1 FROM iam.mandate m WHERE m.principal_id = v_minor AND m.agent_id = v_m.person_id
        AND m.legal_basis <> 'voluntary' AND m.status = 'active' AND m.expires_at > now()) THEN
      v_outcome := 'exists';
    ELSIF v_minor IS NOT NULL AND (SELECT count(*) FROM iam.mandate m WHERE m.principal_id = v_minor AND m.legal_basis <> 'voluntary'
        AND m.status = 'active' AND m.expires_at > now()) >= 2 THEN
      v_outcome := 'limited';                                      -- PROPOSED (PV-17): two at most
    ELSE
      IF v_minor IS NULL THEN
        INSERT INTO iam.person (preferred_locale) SELECT p.preferred_locale FROM iam.person p WHERE p.id = v_m.person_id RETURNING id INTO v_minor;
        INSERT INTO iam.minor (person_id, document_digest, majority_on) VALUES (v_minor, p_minor_digest, p_majority_on);
      END IF;
      SELECT coalesce(array_agg(m.agent_id), '{}') INTO v_others FROM iam.mandate m
       WHERE m.principal_id = v_minor AND m.legal_basis <> 'voluntary' AND m.status = 'active' AND m.expires_at > now();
      INSERT INTO iam.mandate (principal_id, agent_id, scopes, status, valid_from, expires_at, accepted_at, legal_basis)
        VALUES (v_minor, v_m.person_id, p_scopes, 'active', now(), p_majority_on::timestamp AT TIME ZONE 'Africa/Tunis', now(), p_basis)
        RETURNING id INTO v_mandate;
      -- The parent is the actor: they asked for it at the counter. The officer is in iam.counter_mandate.
      INSERT INTO iam.mandate_event (mandate_id, actor_id, action) VALUES (v_mandate, v_m.person_id, 'granted-at-counter');
      v_outcome := 'granted';
    END IF;
  END IF;

  DELETE FROM iam.counter_mandate r WHERE r.created_at < now() - interval '400 days';
  INSERT INTO iam.counter_mandate (tenant_id, officer_person_id, document_type, document_digest, compared, person_id, mandate_id, outcome,
      seen_alone, read_back, kind, link_checked)
    VALUES (p_tenant, p_officer, p_document_type, p_document_digest, v_m.compared, v_m.person_id, v_mandate, v_outcome, false, false, p_basis, p_link_checked);
  RETURN QUERY SELECT v_outcome, v_mandate, CASE WHEN v_outcome = 'granted' THEN v_m.person_id END,
    CASE WHEN v_outcome = 'granted' THEN v_others ELSE '{}'::uuid[] END;
END $$;

-- Revocation at a counter (J3). p_mandate NULL: every open mandate the principal gave; otherwise that one only.
CREATE FUNCTION iam.counter_revoke_mandates(p_tenant uuid, p_officer uuid, p_subject text, p_document_type text, p_document_digest bytea,
  p_names_match boolean, p_mandate uuid)
RETURNS TABLE (outcome text, revoked uuid[], person_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, iam AS $$
#variable_conflict use_column
DECLARE v_m record; v_outcome text; v_ids uuid[] := '{}';
BEGIN
  PERFORM iam.counter_officer_check(p_tenant, p_officer, p_document_type, p_document_digest);
  SELECT * INTO v_m FROM iam.counter_match(p_officer, p_subject, p_document_type, p_document_digest, p_names_match);
  IF (SELECT count(*) FROM iam.counter_mandate r WHERE r.officer_person_id = p_officer AND r.created_at > now() - interval '1 hour') >= 20 THEN
    v_outcome := 'limited';
  ELSIF NOT v_m.matched THEN
    v_outcome := 'not-matched';
  ELSE
    WITH r AS (
      UPDATE iam.mandate m SET status = 'revoked', revoked_at = now(), revoked_by = v_m.person_id, invitation_code_digest = NULL
       WHERE m.principal_id = v_m.person_id AND m.status IN ('proposed', 'active') AND m.expires_at > now() AND (p_mandate IS NULL OR m.id = p_mandate)
      RETURNING m.id)
    SELECT coalesce(array_agg(r.id), '{}') INTO v_ids FROM r;
    INSERT INTO iam.mandate_event (mandate_id, actor_id, action) SELECT x, v_m.person_id, 'revoked-at-counter' FROM unnest(v_ids) AS x;
    v_outcome := CASE WHEN cardinality(v_ids) > 0 THEN 'revoked' ELSE 'nothing-open' END;
  END IF;
  DELETE FROM iam.counter_mandate r WHERE r.created_at < now() - interval '400 days';
  INSERT INTO iam.counter_mandate (tenant_id, officer_person_id, document_type, document_digest, compared, person_id, mandate_id, outcome,
      seen_alone, read_back, kind, revoked_count)
    VALUES (p_tenant, p_officer, p_document_type, p_document_digest, v_m.compared, v_m.person_id,
      CASE WHEN cardinality(v_ids) = 1 THEN v_ids[1] END, v_outcome, false, false, 'revocation', cardinality(v_ids));
  RETURN QUERY SELECT v_outcome, v_ids, CASE WHEN v_outcome = 'revoked' THEN v_m.person_id END;
END $$;

REVOKE ALL ON FUNCTION iam.counter_match(uuid, text, text, bytea, boolean), iam.counter_officer_check(uuid, uuid, text, bytea),
  iam.counter_grant_minor_mandate(uuid, uuid, text, text, bytea, boolean, text, bytea, date, boolean, text[]),
  iam.counter_revoke_mandates(uuid, uuid, text, text, bytea, boolean, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION iam.counter_grant_minor_mandate(uuid, uuid, text, text, bytea, boolean, text, bytea, date, boolean, text[]),
  iam.counter_revoke_mandates(uuid, uuid, text, text, bytea, boolean, uuid) TO civora_core_app;

-- Down Migration
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM iam.mandate WHERE legal_basis <> 'voluntary')
     OR EXISTS (SELECT 1 FROM iam.mandate_event WHERE action IN ('granted-at-counter', 'revoked-at-counter'))
     OR EXISTS (SELECT 1 FROM iam.mandate WHERE status = 'revoked' AND agent_id IS NULL) THEN
    RAISE EXCEPTION 'parental or guardianship mandates exist, mandates were revoked at a counter, or proposed mandates were revoked: going below Phase 9 week 4 would lose them' USING ERRCODE = '55000';
  END IF;
END $$;
DROP FUNCTION iam.counter_revoke_mandates(uuid, uuid, text, text, bytea, boolean, uuid);
DROP FUNCTION iam.counter_grant_minor_mandate(uuid, uuid, text, text, bytea, boolean, text, bytea, date, boolean, text[]);
DROP FUNCTION iam.counter_officer_check(uuid, uuid, text, bytea);
DROP FUNCTION iam.counter_match(uuid, text, text, bytea, boolean);
DELETE FROM iam.counter_mandate WHERE kind <> 'voluntary';
ALTER TABLE iam.counter_mandate DROP CONSTRAINT counter_mandate_granted;
ALTER TABLE iam.counter_mandate DROP CONSTRAINT counter_mandate_outcome_check;
ALTER TABLE iam.counter_mandate ADD CONSTRAINT counter_mandate_outcome_check CHECK (outcome IN ('created', 'not-matched', 'limited'));
ALTER TABLE iam.counter_mandate DROP COLUMN revoked_count;
ALTER TABLE iam.counter_mandate DROP COLUMN link_checked;
ALTER TABLE iam.counter_mandate DROP COLUMN kind;
ALTER TABLE iam.mandate_event DROP CONSTRAINT mandate_event_action_check;
ALTER TABLE iam.mandate_event ADD CONSTRAINT mandate_event_action_check CHECK (
  action IN ('created', 'created-at-counter', 'accepted', 'revoked', 'renounced', 'acted')
  OR action ~ '^(cases|documents|appointments|payments|benefits):(read|submit|manage)$');
DROP TABLE iam.minor;
ALTER TABLE iam.mandate DROP CONSTRAINT mandate_minor_active;
ALTER TABLE iam.mandate DROP CONSTRAINT mandate_agent_by_status;
ALTER TABLE iam.mandate ADD CONSTRAINT mandate_check2 CHECK ((status = 'proposed') = (agent_id IS NULL));
ALTER TABLE iam.mandate DROP CONSTRAINT mandate_duration;
ALTER TABLE iam.mandate ADD CONSTRAINT mandate_check CHECK (expires_at > valid_from AND expires_at <= valid_from + interval '366 days');
ALTER TABLE iam.mandate DROP COLUMN legal_basis;
