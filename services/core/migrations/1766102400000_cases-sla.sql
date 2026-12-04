-- Up Migration
-- Phase 6, week 4 (P6-F4, P6-AC2): deadlines and escalation. The API computes a case's deadline from its case type
-- (working or calendar days) on the country pack's calendar, in the cell's time zone (ADR-022), and starts the clock
-- in the transaction that opens the case. The database keeps the clock honest:
--   - it starts once, when the case is opened, and only moves later;
--   - it stops while the case waits for the applicant (the applicant queue) and starts again when the case leaves that
--     queue; the deadline then moves by the days of the wait, only in the transaction of the step that ended it;
--   - cases.escalate(now) finds open, running, overdue cases not yet escalated for their current deadline, and records
--     an escalation in the hash-chained history with an outbox entry for the office's supervisors.
-- `now` is a parameter so tests run with a controlled clock; the API passes the current time.

ALTER TABLE cases.case
  ADD COLUMN due_at           timestamptz,
  ADD COLUMN clock_paused_at  timestamptz,
  ADD COLUMN escalated_due_at timestamptz,
  ADD COLUMN escalated_at     timestamptz,
  ADD CONSTRAINT case_clock_check CHECK (clock_paused_at IS NULL OR due_at IS NOT NULL),
  ADD CONSTRAINT case_escalation_check CHECK ((escalated_due_at IS NULL) = (escalated_at IS NULL));
COMMENT ON COLUMN cases.case.due_at IS 'P6-F4. When the case is due (end of the last day, cell time zone); null when its case type has no verified or illustrative deadline.';
COMMENT ON COLUMN cases.case.clock_paused_at IS 'Set while the case waits for the applicant: the clock is stopped.';
COMMENT ON COLUMN cases.case.escalated_due_at IS 'The deadline the last escalation was for: a later deadline (after a wait) can be escalated again.';
CREATE INDEX case_overdue_idx ON cases.case (due_at) WHERE closed_at IS NULL AND clock_paused_at IS NULL AND due_at IS NOT NULL;

ALTER TABLE cases.outbox DROP CONSTRAINT outbox_event_type_check;
ALTER TABLE cases.outbox ADD CONSTRAINT outbox_event_type_check
  CHECK (event_type IN ('case.opened', 'case.transitioned', 'case.assigned', 'case.document-added', 'case.document-refused', 'case.sla-escalated'));

-- Timestamps in event data: always UTC, so the hashed text does not depend on the session's time zone.
CREATE FUNCTION cases.utc_text(p timestamptz) RETURNS text LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT to_char(p AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
$$;

-- The applicant who has just opened the case starts its clock, in the same transaction, once.
CREATE FUNCTION cases.start_clock(p_case uuid, p_due_at timestamptz) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, cases AS $$
DECLARE
  v_case cases.case;
BEGIN
  SELECT * INTO v_case FROM cases.case c WHERE c.id = p_case FOR UPDATE;
  IF NOT FOUND OR cases.current_person() IS NULL OR cases.current_tenant() IS NOT NULL OR v_case.applicant_id <> cases.current_person() THEN
    RAISE EXCEPTION 'case not found' USING ERRCODE = '42704';
  END IF;
  IF v_case.version <> 1 OR v_case.due_at IS NOT NULL OR v_case.submitted_at < now() THEN
    RAISE EXCEPTION 'the clock starts once, in the transaction that opens the case' USING ERRCODE = '55000';
  END IF;
  IF p_due_at IS NULL OR p_due_at <= v_case.submitted_at OR p_due_at > v_case.submitted_at + interval '400 days' THEN
    RAISE EXCEPTION 'a deadline after the submission, within 400 days' USING ERRCODE = '22023';
  END IF;
  UPDATE cases.case c SET due_at = p_due_at WHERE c.id = p_case;
END $$;

-- After the step that ended a wait for the applicant, by the same caller and in the same transaction: the deadline
-- moves later by the days of the wait (computed by the API on the pack calendar), once, recorded in the history.
CREATE FUNCTION cases.extend_clock(p_case uuid, p_due_at timestamptz) RETURNS TABLE (seq integer, at timestamptz)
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

-- The sweep: open cases whose clock runs and whose deadline has passed at p_now, not yet escalated for that deadline.
-- One event and one outbox entry each; at most p_limit per call (1 to 500); rows locked by a step in progress are left
-- for the next call (SKIP LOCKED), so several instances of the API can sweep at once.
CREATE FUNCTION cases.escalate(p_now timestamptz, p_limit integer)
  RETURNS TABLE (o_case uuid, o_tenant uuid, o_office uuid, o_due_at timestamptz, o_seq integer)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, cases AS $$
DECLARE
  v_case cases.case;
  v_last cases.case_event;
  v_at   timestamptz;
  v_data jsonb;
BEGIN
  IF p_now IS NULL THEN RAISE EXCEPTION 'now is required' USING ERRCODE = '22023'; END IF;
  FOR v_case IN
    SELECT * FROM cases.case c
     WHERE c.closed_at IS NULL AND c.due_at IS NOT NULL AND c.clock_paused_at IS NULL AND c.due_at <= p_now
       AND c.escalated_due_at IS DISTINCT FROM c.due_at
     ORDER BY c.due_at, c.id
     LIMIT least(greatest(coalesce(p_limit, 100), 1), 500)
     FOR UPDATE SKIP LOCKED
  LOOP
    SELECT * INTO v_last FROM cases.case_event e WHERE e.case_id = v_case.id ORDER BY e.seq DESC LIMIT 1;
    v_at := clock_timestamp();
    v_data := jsonb_build_object('dueAt', cases.utc_text(v_case.due_at), 'checkedAt', cases.utc_text(p_now), 'to', 'supervisor');
    INSERT INTO cases.case_event (case_id, seq, at, actor_kind, actor_id, transition, from_state, to_state, data, prev_hash, hash)
    VALUES (v_case.id, v_last.seq + 1, v_at, 'system', NULL, 'sla-escalated', v_case.state, v_case.state, v_data, v_last.hash,
            cases.event_hash(v_last.hash, v_case.id, v_last.seq + 1, v_at, 'system', NULL, 'sla-escalated', v_case.state, v_case.state, NULL, NULL, v_data));
    UPDATE cases.case c SET escalated_due_at = v_case.due_at, escalated_at = v_at WHERE c.id = v_case.id;
    INSERT INTO cases.outbox (event_type, case_id, seq, payload)
    VALUES ('case.sla-escalated', v_case.id, v_last.seq + 1, jsonb_build_object('caseId', v_case.id, 'tenantId', v_case.tenant_id,
            'officeId', v_case.office_id, 'caseType', v_case.case_type, 'dueAt', cases.utc_text(v_case.due_at), 'seq', v_last.seq + 1));
    o_case := v_case.id; o_tenant := v_case.tenant_id; o_office := v_case.office_id; o_due_at := v_case.due_at; o_seq := v_last.seq + 1;
    RETURN NEXT;
  END LOOP;
END $$;

-- Four-eyes looks at the last workflow step: assignments, documents and the system's own events are not steps.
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

REVOKE ALL ON FUNCTION cases.start_clock(uuid, timestamptz), cases.extend_clock(uuid, timestamptz), cases.escalate(timestamptz, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cases.start_clock(uuid, timestamptz), cases.extend_clock(uuid, timestamptz), cases.escalate(timestamptz, integer) TO civora_core_app;

-- Down Migration
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM cases.case_event WHERE transition IN ('sla-escalated', 'sla-extended')) THEN
    RAISE EXCEPTION 'deadline events exist; going below week 4 would lose their audit' USING ERRCODE = '55000';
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

DROP FUNCTION cases.escalate(timestamptz, integer);
DROP FUNCTION cases.extend_clock(uuid, timestamptz);
DROP FUNCTION cases.start_clock(uuid, timestamptz);
DROP FUNCTION cases.utc_text(timestamptz);
ALTER TABLE cases.outbox DROP CONSTRAINT outbox_event_type_check;
ALTER TABLE cases.outbox ADD CONSTRAINT outbox_event_type_check
  CHECK (event_type IN ('case.opened', 'case.transitioned', 'case.assigned', 'case.document-added', 'case.document-refused'));
DROP INDEX cases.case_overdue_idx;
ALTER TABLE cases.case DROP CONSTRAINT case_escalation_check, DROP CONSTRAINT case_clock_check,
  DROP COLUMN escalated_at, DROP COLUMN escalated_due_at, DROP COLUMN clock_paused_at, DROP COLUMN due_at;
