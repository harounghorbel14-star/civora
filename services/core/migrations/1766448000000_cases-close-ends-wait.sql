-- Up Migration
-- Phase 6 week 9, found by the AC1 acceptance test (doc phase-6/08 §3): a case closed by a final step taken while it
-- waited for the applicant (for example "close: no response" after a correction request) kept its clock stopped after
-- closing, and its deadline was not moved by the days of the wait. The staff view then showed a stopped clock on a
-- closed case, and "deadline met" (the case page and the office dashboard) compared the closing with a deadline that
-- counted the applicant's wait against the institution. Now closing ends the wait, and the deadline moves by the days of
-- the wait in the same transaction, as it does when the applicant answers. Cases closed before this migration are left as
-- they are (synthetic data only so far; no cell holds real cases).

CREATE OR REPLACE FUNCTION cases.extend_clock(p_case uuid, p_due_at timestamptz) RETURNS TABLE (seq integer, at timestamptz)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, cases AS $$
DECLARE
  v_person uuid := cases.current_person();
  v_case   cases.case;
  v_last   cases.case_event;
  v_wait   cases.task;
  v_at     timestamptz := clock_timestamp();
  v_data   jsonb;
BEGIN
  IF v_person IS NULL THEN RAISE EXCEPTION 'no caller' USING ERRCODE = '42501'; END IF;
  SELECT * INTO v_case FROM cases.case c WHERE c.id = p_case FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'case not found' USING ERRCODE = '42704'; END IF;
  SELECT * INTO v_last FROM cases.case_event e WHERE e.case_id = p_case ORDER BY e.seq DESC LIMIT 1;
  -- The step that ended the wait: the latest event, by this caller, in this transaction.
  IF v_last.actor_id IS DISTINCT FROM v_person OR v_last.at < now() THEN
    RAISE EXCEPTION 'case not found' USING ERRCODE = '42704';
  END IF;
  SELECT * INTO v_wait FROM cases.task t WHERE t.case_id = p_case AND t.closed_seq = v_last.seq AND t.queue = 'applicant';
  -- The step that ended the wait may also have closed the case (a final step taken while waiting): the deadline still
  -- moves by the days of the wait, so that "met" compares the closing with the institution's own time.
  IF NOT FOUND OR v_case.due_at IS NULL OR v_case.clock_paused_at IS NOT NULL THEN
    RAISE EXCEPTION 'the deadline moves only after a wait for the applicant has ended' USING ERRCODE = '55000';
  END IF;
  -- Later only, and by no more than twice the wait plus ten days (weekends and holidays within the added days).
  IF p_due_at IS NULL OR p_due_at <= v_case.due_at OR p_due_at - v_case.due_at > (v_last.at - v_wait.created_at) * 2 + interval '10 days' THEN
    RAISE EXCEPTION 'the deadline moves later, by the days of the wait' USING ERRCODE = '22023';
  END IF;
  v_data := jsonb_build_object('previousDueAt', cases.utc_text(v_case.due_at), 'dueAt', cases.utc_text(p_due_at),
                               'waitFrom', cases.utc_text(v_wait.created_at), 'waitTo', cases.utc_text(v_last.at));
  INSERT INTO cases.case_event (case_id, seq, at, actor_kind, actor_id, transition, from_state, to_state, data, prev_hash, hash)
  VALUES (p_case, v_last.seq + 1, v_at, 'system', NULL, 'sla-extended', v_case.state, v_case.state, v_data, v_last.hash,
          cases.event_hash(v_last.hash, p_case, v_last.seq + 1, v_at, 'system', NULL, 'sla-extended', v_case.state, v_case.state, NULL, NULL, v_data));
  UPDATE cases.case c SET due_at = p_due_at WHERE c.id = p_case;
  RETURN QUERY SELECT v_last.seq + 1, v_at;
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
  SELECT * INTO v_step FROM cases.case_event e
   WHERE e.case_id = p_case AND e.actor_kind <> 'system' AND e.transition NOT IN ('claim', 'assign', 'document-added', 'document-refused')
   ORDER BY e.seq DESC LIMIT 1;
  IF p_actor = 'supervisor' AND v_step.actor_id = v_person THEN
    RAISE EXCEPTION 'four-eyes: a supervisor cannot confirm their own step' USING ERRCODE = '42501';
  END IF;
  v_hash := cases.event_hash(v_last.hash, p_case, v_last.seq + 1, v_at, p_actor, v_person, p_transition, p_from, p_to, p_reason, p_note, NULL);
  INSERT INTO cases.case_event (case_id, seq, at, actor_kind, actor_id, transition, from_state, to_state, reason_code, note, prev_hash, hash)
  VALUES (p_case, v_last.seq + 1, v_at, p_actor, v_person, p_transition, p_from, p_to, p_reason, p_note, v_last.hash, v_hash);
  UPDATE cases.case c SET state = p_to, public_status = p_public_status, version = c.version + 1, updated_at = v_at,
         public_status_at = CASE WHEN c.public_status <> p_public_status THEN v_at ELSE c.public_status_at END,
         closed_at = CASE WHEN p_final THEN v_at END,
         -- The clock stops while the case waits for the applicant and starts again, unchanged, when it leaves that queue;
         -- cases.extend_clock then moves the deadline by the days of the wait, in the same transaction.
         -- Closing ends any wait: a case closed while waiting for the applicant has no clock stopped any more.
         clock_paused_at = CASE WHEN c.due_at IS NULL THEN c.clock_paused_at
                                WHEN p_final THEN NULL
                                WHEN p_queue = 'applicant' THEN coalesce(c.clock_paused_at, v_at)
                                ELSE NULL END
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

-- Down Migration
CREATE OR REPLACE FUNCTION cases.extend_clock(p_case uuid, p_due_at timestamptz) RETURNS TABLE (seq integer, at timestamptz)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, cases AS $$
DECLARE
  v_person uuid := cases.current_person();
  v_case   cases.case;
  v_last   cases.case_event;
  v_wait   cases.task;
  v_at     timestamptz := clock_timestamp();
  v_data   jsonb;
BEGIN
  IF v_person IS NULL THEN RAISE EXCEPTION 'no caller' USING ERRCODE = '42501'; END IF;
  SELECT * INTO v_case FROM cases.case c WHERE c.id = p_case FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'case not found' USING ERRCODE = '42704'; END IF;
  SELECT * INTO v_last FROM cases.case_event e WHERE e.case_id = p_case ORDER BY e.seq DESC LIMIT 1;
  -- The step that ended the wait: the latest event, by this caller, in this transaction.
  IF v_last.actor_id IS DISTINCT FROM v_person OR v_last.at < now() THEN
    RAISE EXCEPTION 'case not found' USING ERRCODE = '42704';
  END IF;
  SELECT * INTO v_wait FROM cases.task t WHERE t.case_id = p_case AND t.closed_seq = v_last.seq AND t.queue = 'applicant';
  IF NOT FOUND OR v_case.due_at IS NULL OR v_case.clock_paused_at IS NOT NULL OR v_case.closed_at IS NOT NULL THEN
    RAISE EXCEPTION 'the deadline moves only after a wait for the applicant has ended' USING ERRCODE = '55000';
  END IF;
  -- Later only, and by no more than twice the wait plus ten days (weekends and holidays within the added days).
  IF p_due_at IS NULL OR p_due_at <= v_case.due_at OR p_due_at - v_case.due_at > (v_last.at - v_wait.created_at) * 2 + interval '10 days' THEN
    RAISE EXCEPTION 'the deadline moves later, by the days of the wait' USING ERRCODE = '22023';
  END IF;
  v_data := jsonb_build_object('previousDueAt', cases.utc_text(v_case.due_at), 'dueAt', cases.utc_text(p_due_at),
                               'waitFrom', cases.utc_text(v_wait.created_at), 'waitTo', cases.utc_text(v_last.at));
  INSERT INTO cases.case_event (case_id, seq, at, actor_kind, actor_id, transition, from_state, to_state, data, prev_hash, hash)
  VALUES (p_case, v_last.seq + 1, v_at, 'system', NULL, 'sla-extended', v_case.state, v_case.state, v_data, v_last.hash,
          cases.event_hash(v_last.hash, p_case, v_last.seq + 1, v_at, 'system', NULL, 'sla-extended', v_case.state, v_case.state, NULL, NULL, v_data));
  UPDATE cases.case c SET due_at = p_due_at WHERE c.id = p_case;
  RETURN QUERY SELECT v_last.seq + 1, v_at;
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
  SELECT * INTO v_step FROM cases.case_event e
   WHERE e.case_id = p_case AND e.actor_kind <> 'system' AND e.transition NOT IN ('claim', 'assign', 'document-added', 'document-refused')
   ORDER BY e.seq DESC LIMIT 1;
  IF p_actor = 'supervisor' AND v_step.actor_id = v_person THEN
    RAISE EXCEPTION 'four-eyes: a supervisor cannot confirm their own step' USING ERRCODE = '42501';
  END IF;
  v_hash := cases.event_hash(v_last.hash, p_case, v_last.seq + 1, v_at, p_actor, v_person, p_transition, p_from, p_to, p_reason, p_note, NULL);
  INSERT INTO cases.case_event (case_id, seq, at, actor_kind, actor_id, transition, from_state, to_state, reason_code, note, prev_hash, hash)
  VALUES (p_case, v_last.seq + 1, v_at, p_actor, v_person, p_transition, p_from, p_to, p_reason, p_note, v_last.hash, v_hash);
  UPDATE cases.case c SET state = p_to, public_status = p_public_status, version = c.version + 1, updated_at = v_at,
         public_status_at = CASE WHEN c.public_status <> p_public_status THEN v_at ELSE c.public_status_at END,
         closed_at = CASE WHEN p_final THEN v_at END,
         -- The clock stops while the case waits for the applicant and starts again, unchanged, when it leaves that queue;
         -- cases.extend_clock then moves the deadline by the days of the wait, in the same transaction.
         clock_paused_at = CASE WHEN c.due_at IS NULL OR p_final THEN c.clock_paused_at
                                WHEN p_queue = 'applicant' THEN coalesce(c.clock_paused_at, v_at)
                                ELSE NULL END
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
