-- Up Migration
-- Phase 6, week 3 (P6-F2, P6-DB3, P6-SEC4): documents attached to a case. The object is in object storage (ADR-020),
-- envelope-encrypted by the API; here only its key, digest, type, size and the scan that cleared it. Nothing is
-- written here before a malware scan said "clean" (the API scans first); an upload the scanner refuses is never
-- stored, only recorded as an event with its digest and the signature found.
--
-- The applicant adds documents to their own open case. Which document codes a case type accepts, and in which states
-- the applicant may add them, is decided by the engine from the country pack (P6-A2), as for transitions.

ALTER TABLE cases.case_document
  ADD COLUMN scanner    text CHECK (length(scanner) BETWEEN 1 AND 200),
  ADD COLUMN file_name  text CHECK (length(file_name) BETWEEN 1 AND 200 AND file_name !~ '[/\\[:cntrl:]]');
COMMENT ON COLUMN cases.case_document.scanner IS 'The engine and signature version that found the file clean (for example ClamAV 1.4.x/<version>/<date>).';
COMMENT ON COLUMN cases.case_document.file_name IS 'The name the applicant gave the file, without any path; shown to staff only.';

ALTER TABLE cases.outbox DROP CONSTRAINT outbox_event_type_check;
ALTER TABLE cases.outbox ADD CONSTRAINT outbox_event_type_check
  CHECK (event_type IN ('case.opened', 'case.transitioned', 'case.assigned', 'case.document-added', 'case.document-refused'));

-- The applicant's own open case, locked; "not found" for anything else (no probing).
CREATE FUNCTION cases.applicant_case(p_case uuid) RETURNS cases.case
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, cases AS $$
DECLARE
  v_case cases.case;
BEGIN
  SELECT * INTO v_case FROM cases.case c WHERE c.id = p_case FOR UPDATE;
  IF NOT FOUND OR cases.current_person() IS NULL OR cases.current_tenant() IS NOT NULL OR v_case.applicant_id <> cases.current_person() THEN
    RAISE EXCEPTION 'case not found' USING ERRCODE = '42704';
  END IF;
  IF v_case.closed_at IS NOT NULL THEN RAISE EXCEPTION 'the case is closed' USING ERRCODE = '55000'; END IF;
  RETURN v_case;
END $$;

-- A document the scanner found clean, already stored (encrypted) under p_object_key.
CREATE FUNCTION cases.add_document(p_case uuid, p_id uuid, p_document_code text, p_object_key text, p_media_type text, p_size integer,
                                   p_sha256 bytea, p_scanner text, p_file_name text)
  RETURNS TABLE (seq integer, at timestamptz)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, cases AS $$
DECLARE
  v_case cases.case := cases.applicant_case(p_case);
  v_last cases.case_event;
  v_at   timestamptz := clock_timestamp();
  v_data jsonb;
BEGIN
  -- At most 20 documents per case: a bound on abuse, not a business rule.
  IF (SELECT count(*) FROM cases.case_document d WHERE d.case_id = p_case) >= 20 THEN
    RAISE EXCEPTION 'too many documents on this case' USING ERRCODE = '54000';
  END IF;
  INSERT INTO cases.case_document (id, case_id, document_code, object_key, media_type, size_bytes, sha256, scan_status, uploaded_by, uploaded_at, scanner, file_name)
  VALUES (p_id, p_case, p_document_code, p_object_key, p_media_type, p_size, p_sha256, 'clean', v_case.applicant_id, v_at, p_scanner, p_file_name);
  SELECT * INTO v_last FROM cases.case_event e WHERE e.case_id = p_case ORDER BY e.seq DESC LIMIT 1;
  v_data := jsonb_build_object('documentId', p_id, 'documentCode', p_document_code, 'mediaType', p_media_type, 'sizeBytes', p_size,
                               'sha256', encode(p_sha256, 'hex'));
  INSERT INTO cases.case_event (case_id, seq, at, actor_kind, actor_id, transition, from_state, to_state, data, prev_hash, hash)
  VALUES (p_case, v_last.seq + 1, v_at, 'applicant', v_case.applicant_id, 'document-added', v_case.state, v_case.state, v_data, v_last.hash,
          cases.event_hash(v_last.hash, p_case, v_last.seq + 1, v_at, 'applicant', v_case.applicant_id, 'document-added', v_case.state, v_case.state, NULL, NULL, v_data));
  UPDATE cases.case c SET updated_at = v_at WHERE c.id = p_case;
  INSERT INTO cases.outbox (event_type, case_id, seq, payload)
  VALUES ('case.document-added', p_case, v_last.seq + 1, jsonb_build_object('caseId', p_case, 'tenantId', v_case.tenant_id, 'officeId', v_case.office_id,
          'documentId', p_id, 'documentCode', p_document_code, 'seq', v_last.seq + 1));
  RETURN QUERY SELECT v_last.seq + 1, v_at;
END $$;

-- An upload the scanner refused: not stored; recorded with its digest and what was found, for the institution's audit.
CREATE FUNCTION cases.refuse_document(p_case uuid, p_document_code text, p_sha256 bytea, p_signature text, p_scanner text)
  RETURNS TABLE (seq integer, at timestamptz)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, cases AS $$
DECLARE
  v_case cases.case := cases.applicant_case(p_case);
  v_last cases.case_event;
  v_at   timestamptz := clock_timestamp();
  v_data jsonb;
BEGIN
  IF (SELECT count(*) FROM cases.case_event e WHERE e.case_id = p_case AND e.transition = 'document-refused') >= 20 THEN
    RAISE EXCEPTION 'too many refused uploads on this case' USING ERRCODE = '54000';
  END IF;
  SELECT * INTO v_last FROM cases.case_event e WHERE e.case_id = p_case ORDER BY e.seq DESC LIMIT 1;
  v_data := jsonb_build_object('documentCode', p_document_code, 'sha256', encode(p_sha256, 'hex'), 'reason', 'malware',
                               'signature', left(p_signature, 200), 'scanner', left(p_scanner, 200));
  INSERT INTO cases.case_event (case_id, seq, at, actor_kind, actor_id, transition, from_state, to_state, data, prev_hash, hash)
  VALUES (p_case, v_last.seq + 1, v_at, 'applicant', v_case.applicant_id, 'document-refused', v_case.state, v_case.state, v_data, v_last.hash,
          cases.event_hash(v_last.hash, p_case, v_last.seq + 1, v_at, 'applicant', v_case.applicant_id, 'document-refused', v_case.state, v_case.state, NULL, NULL, v_data));
  INSERT INTO cases.outbox (event_type, case_id, seq, payload)
  VALUES ('case.document-refused', p_case, v_last.seq + 1, jsonb_build_object('caseId', p_case, 'tenantId', v_case.tenant_id, 'officeId', v_case.office_id,
          'documentCode', p_document_code, 'seq', v_last.seq + 1));
  RETURN QUERY SELECT v_last.seq + 1, v_at;
END $$;

-- Four-eyes looks at the last workflow step: assignments and documents are not steps.
CREATE OR REPLACE FUNCTION cases.apply_transition(p_case uuid, p_expected_version integer, p_actor text, p_transition text,
                                       p_from text, p_to text, p_public_status text, p_final boolean,
                                       p_reason text, p_note text, p_queue text)
  RETURNS TABLE (version integer, seq integer, at timestamptz)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, cases AS $$
DECLARE
  v_person uuid := cases.current_person();
  v_case   cases.case;
  v_last   cases.case_event;
  v_step   cases.case_event;
  v_at     timestamptz := clock_timestamp();
  v_hash   bytea;
BEGIN
  IF v_person IS NULL THEN RAISE EXCEPTION 'no caller' USING ERRCODE = '42501'; END IF;
  SELECT * INTO v_case FROM cases.case c WHERE c.id = p_case FOR UPDATE;
  -- Not found and not visible look the same to the caller (no probing of other tenants' or offices' case ids).
  IF NOT FOUND
     OR (p_actor = 'applicant' AND (cases.current_tenant() IS NOT NULL OR v_case.applicant_id <> v_person))
     OR (p_actor IN ('officer', 'supervisor') AND (cases.current_tenant() IS NULL OR v_case.tenant_id <> cases.current_tenant()
         OR v_case.office_id IS NULL OR NOT (v_case.office_id = ANY (cases.current_units()))))
     OR p_actor NOT IN ('applicant', 'officer', 'supervisor') THEN
    RAISE EXCEPTION 'case not found' USING ERRCODE = '42704';
  END IF;
  IF p_actor IN ('officer', 'supervisor') AND NOT (p_actor = ANY (cases.current_actors())) THEN
    RAISE EXCEPTION 'the caller is not a case %', p_actor USING ERRCODE = '42501';
  END IF;
  IF p_actor = 'officer' AND v_case.assignee IS DISTINCT FROM v_person THEN
    RAISE EXCEPTION 'only the officer the case is assigned to can act on it' USING ERRCODE = '42501';
  END IF;
  IF p_actor = 'supervisor' AND NOT (v_case.office_id = ANY (cases.current_supervised())) THEN
    RAISE EXCEPTION 'the caller does not supervise this office' USING ERRCODE = '42501';
  END IF;
  IF v_case.version <> p_expected_version OR v_case.state <> p_from OR v_case.closed_at IS NOT NULL THEN
    RAISE EXCEPTION 'the case has changed: version %, state %', v_case.version, v_case.state USING ERRCODE = '55000';
  END IF;
  SELECT * INTO v_last FROM cases.case_event e WHERE e.case_id = p_case ORDER BY e.seq DESC LIMIT 1;
  SELECT * INTO v_step FROM cases.case_event e WHERE e.case_id = p_case AND e.transition NOT IN ('claim', 'assign', 'document-added', 'document-refused') ORDER BY e.seq DESC LIMIT 1;
  IF p_actor = 'supervisor' AND v_step.actor_id = v_person THEN
    RAISE EXCEPTION 'four-eyes: a supervisor cannot confirm their own step' USING ERRCODE = '42501';
  END IF;
  v_hash := cases.event_hash(v_last.hash, p_case, v_last.seq + 1, v_at, p_actor, v_person, p_transition, p_from, p_to, p_reason, p_note, NULL);
  INSERT INTO cases.case_event (case_id, seq, at, actor_kind, actor_id, transition, from_state, to_state, reason_code, note, prev_hash, hash)
  VALUES (p_case, v_last.seq + 1, v_at, p_actor, v_person, p_transition, p_from, p_to, p_reason, p_note, v_last.hash, v_hash);
  UPDATE cases.case c SET state = p_to, public_status = p_public_status, version = c.version + 1, updated_at = v_at,
         public_status_at = CASE WHEN c.public_status <> p_public_status THEN v_at ELSE c.public_status_at END,
         closed_at = CASE WHEN p_final THEN v_at END
   WHERE c.id = p_case;
  UPDATE cases.task t SET state = 'done', closed_seq = v_last.seq + 1, closed_at = v_at WHERE t.case_id = p_case AND t.state = 'open';
  IF p_queue IS NOT NULL AND NOT p_final THEN
    INSERT INTO cases.task (case_id, tenant_id, queue, opened_seq, created_at) VALUES (p_case, v_case.tenant_id, p_queue, v_last.seq + 1, v_at);
  END IF;
  INSERT INTO cases.outbox (event_type, case_id, seq, payload)
  VALUES ('case.transitioned', p_case, v_last.seq + 1, jsonb_build_object('caseId', p_case, 'tenantId', v_case.tenant_id,
          'caseType', v_case.case_type, 'officeId', v_case.office_id, 'transition', p_transition, 'state', p_to,
          'publicStatus', p_public_status, 'seq', v_last.seq + 1));
  RETURN QUERY SELECT v_case.version + 1, v_last.seq + 1, v_at;
END $$;

REVOKE ALL ON FUNCTION cases.applicant_case(uuid),
  cases.add_document(uuid, uuid, text, text, text, integer, bytea, text, text),
  cases.refuse_document(uuid, text, bytea, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cases.add_document(uuid, uuid, text, text, text, integer, bytea, text, text),
  cases.refuse_document(uuid, text, bytea, text, text) TO civora_core_app;

-- Down Migration
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM cases.outbox WHERE event_type IN ('case.document-added', 'case.document-refused'))
     OR EXISTS (SELECT 1 FROM cases.case_document) THEN
    RAISE EXCEPTION 'case documents exist; going below week 3 would lose their audit' USING ERRCODE = '55000';
  END IF;
END $$;
CREATE OR REPLACE FUNCTION cases.apply_transition(p_case uuid, p_expected_version integer, p_actor text, p_transition text,
                                       p_from text, p_to text, p_public_status text, p_final boolean,
                                       p_reason text, p_note text, p_queue text)
  RETURNS TABLE (version integer, seq integer, at timestamptz)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, cases AS $$
DECLARE
  v_person uuid := cases.current_person();
  v_case   cases.case;
  v_last   cases.case_event;
  v_step   cases.case_event;
  v_at     timestamptz := clock_timestamp();
  v_hash   bytea;
BEGIN
  IF v_person IS NULL THEN RAISE EXCEPTION 'no caller' USING ERRCODE = '42501'; END IF;
  SELECT * INTO v_case FROM cases.case c WHERE c.id = p_case FOR UPDATE;
  -- Not found and not visible look the same to the caller (no probing of other tenants' or offices' case ids).
  IF NOT FOUND
     OR (p_actor = 'applicant' AND (cases.current_tenant() IS NOT NULL OR v_case.applicant_id <> v_person))
     OR (p_actor IN ('officer', 'supervisor') AND (cases.current_tenant() IS NULL OR v_case.tenant_id <> cases.current_tenant()
         OR v_case.office_id IS NULL OR NOT (v_case.office_id = ANY (cases.current_units()))))
     OR p_actor NOT IN ('applicant', 'officer', 'supervisor') THEN
    RAISE EXCEPTION 'case not found' USING ERRCODE = '42704';
  END IF;
  IF p_actor IN ('officer', 'supervisor') AND NOT (p_actor = ANY (cases.current_actors())) THEN
    RAISE EXCEPTION 'the caller is not a case %', p_actor USING ERRCODE = '42501';
  END IF;
  IF p_actor = 'officer' AND v_case.assignee IS DISTINCT FROM v_person THEN
    RAISE EXCEPTION 'only the officer the case is assigned to can act on it' USING ERRCODE = '42501';
  END IF;
  IF p_actor = 'supervisor' AND NOT (v_case.office_id = ANY (cases.current_supervised())) THEN
    RAISE EXCEPTION 'the caller does not supervise this office' USING ERRCODE = '42501';
  END IF;
  IF v_case.version <> p_expected_version OR v_case.state <> p_from OR v_case.closed_at IS NOT NULL THEN
    RAISE EXCEPTION 'the case has changed: version %, state %', v_case.version, v_case.state USING ERRCODE = '55000';
  END IF;
  SELECT * INTO v_last FROM cases.case_event e WHERE e.case_id = p_case ORDER BY e.seq DESC LIMIT 1;
  SELECT * INTO v_step FROM cases.case_event e WHERE e.case_id = p_case AND e.transition NOT IN ('claim', 'assign') ORDER BY e.seq DESC LIMIT 1;
  IF p_actor = 'supervisor' AND v_step.actor_id = v_person THEN
    RAISE EXCEPTION 'four-eyes: a supervisor cannot confirm their own step' USING ERRCODE = '42501';
  END IF;
  v_hash := cases.event_hash(v_last.hash, p_case, v_last.seq + 1, v_at, p_actor, v_person, p_transition, p_from, p_to, p_reason, p_note, NULL);
  INSERT INTO cases.case_event (case_id, seq, at, actor_kind, actor_id, transition, from_state, to_state, reason_code, note, prev_hash, hash)
  VALUES (p_case, v_last.seq + 1, v_at, p_actor, v_person, p_transition, p_from, p_to, p_reason, p_note, v_last.hash, v_hash);
  UPDATE cases.case c SET state = p_to, public_status = p_public_status, version = c.version + 1, updated_at = v_at,
         public_status_at = CASE WHEN c.public_status <> p_public_status THEN v_at ELSE c.public_status_at END,
         closed_at = CASE WHEN p_final THEN v_at END
   WHERE c.id = p_case;
  UPDATE cases.task t SET state = 'done', closed_seq = v_last.seq + 1, closed_at = v_at WHERE t.case_id = p_case AND t.state = 'open';
  IF p_queue IS NOT NULL AND NOT p_final THEN
    INSERT INTO cases.task (case_id, tenant_id, queue, opened_seq, created_at) VALUES (p_case, v_case.tenant_id, p_queue, v_last.seq + 1, v_at);
  END IF;
  INSERT INTO cases.outbox (event_type, case_id, seq, payload)
  VALUES ('case.transitioned', p_case, v_last.seq + 1, jsonb_build_object('caseId', p_case, 'tenantId', v_case.tenant_id,
          'caseType', v_case.case_type, 'officeId', v_case.office_id, 'transition', p_transition, 'state', p_to,
          'publicStatus', p_public_status, 'seq', v_last.seq + 1));
  RETURN QUERY SELECT v_case.version + 1, v_last.seq + 1, v_at;
END $$;
DROP FUNCTION cases.refuse_document(uuid, text, bytea, text, text);
DROP FUNCTION cases.add_document(uuid, uuid, text, text, text, integer, bytea, text, text);
DROP FUNCTION cases.applicant_case(uuid);
ALTER TABLE cases.outbox DROP CONSTRAINT outbox_event_type_check;
ALTER TABLE cases.outbox ADD CONSTRAINT outbox_event_type_check CHECK (event_type IN ('case.opened', 'case.transitioned', 'case.assigned'));
ALTER TABLE cases.case_document DROP COLUMN file_name, DROP COLUMN scanner;
