-- Up Migration
-- Phase 6, week 2 (P6-F3, P6-SEC2, P6-SEC3): offices, jurisdiction routing, assignment and queues, and the status page
-- on the case engine (P3-R2 moves off the synthetic directory).
--
-- An office is an organisation unit of the institution (a branch or a team in iam, ADR-001: referenced by uuid, no
-- foreign key into iam) that handles the requests of some jurisdictions. A new case goes to the one active office of
-- the institution whose jurisdictions contain the applicant's jurisdiction.
--
-- Staff see a case only when its office is one of their units (app.case_units, set by the API from iam through the
-- identity-access public API). An officer acts only on a case assigned to them; a supervisor acts only on cases of an
-- office they supervise (app.case_supervised). The same rules are decided in Cedar by the API first (workspace.cedar);
-- the database refuses on its own if the API ever gets them wrong.
--
-- Events gain a `data` column (the assignee of an assignment). The hash covers it when it is set, and is unchanged
-- for events without data, so the week-1 chains still verify.

CREATE FUNCTION cases.current_units() RETURNS uuid[]
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT coalesce(string_to_array(nullif(current_setting('app.case_units', true), ''), ',')::uuid[], '{}'::uuid[]) $$;
CREATE FUNCTION cases.current_supervised() RETURNS uuid[]
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT coalesce(string_to_array(nullif(current_setting('app.case_supervised', true), ''), ',')::uuid[], '{}'::uuid[]) $$;

-- P6-F3. Offices and the jurisdictions they serve. Public: no personal data.
CREATE TABLE cases.office (
  unit_id        uuid PRIMARY KEY,
  tenant_id      uuid NOT NULL,
  name           jsonb NOT NULL CHECK (name ?& ARRAY['ar', 'fr', 'en'] AND length(name::text) <= 1000),
  jurisdictions  text[] NOT NULL CHECK (cardinality(jurisdictions) BETWEEN 1 AND 200
                   AND array_to_string(jurisdictions, ',') ~ '^[A-Z]{2}-[A-Z0-9]{1,6}(-[A-Z0-9]{1,6}){0,2}(,[A-Z]{2}-[A-Z0-9]{1,6}(-[A-Z0-9]{1,6}){0,2})*$'),
  active         boolean NOT NULL DEFAULT true,
  changed_by     uuid NOT NULL,
  changed_at     timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE cases.office IS 'P6-F3. An organisation unit (iam branch or team, by uuid) that handles the cases of some jurisdictions. Within a tenant, a jurisdiction belongs to one active office at most.';
CREATE INDEX ON cases.office (tenant_id) WHERE active;
ALTER TABLE cases.office ENABLE ROW LEVEL SECURITY;
CREATE POLICY office_public ON cases.office FOR SELECT USING (true);

ALTER TABLE cases.case
  ADD COLUMN office_id         uuid REFERENCES cases.office (unit_id),
  ADD COLUMN jurisdiction      text CHECK (jurisdiction ~ '^[A-Z]{2}-[A-Z0-9]{1,6}(-[A-Z0-9]{1,6}){0,2}$'),
  ADD COLUMN assignee          uuid,
  ADD COLUMN assigned_at       timestamptz,
  ADD COLUMN public_status_at  timestamptz;
UPDATE cases.case SET public_status_at = updated_at;
ALTER TABLE cases.case ALTER COLUMN public_status_at SET NOT NULL, ALTER COLUMN public_status_at SET DEFAULT now(),
  ADD CONSTRAINT case_assignment_pair CHECK ((assignee IS NULL) = (assigned_at IS NULL)),
  ADD CONSTRAINT case_office_pair CHECK ((office_id IS NULL) = (jurisdiction IS NULL));
COMMENT ON COLUMN cases.case.office_id IS 'The office the case was routed to (P6-F3). Null only for cases opened before week 2: no member of staff sees those.';
CREATE INDEX ON cases.case (office_id, submitted_at) WHERE closed_at IS NULL;
CREATE INDEX ON cases.case (assignee) WHERE closed_at IS NULL;

ALTER TABLE cases.case_event ADD COLUMN data jsonb CHECK (data IS NULL OR (jsonb_typeof(data) = 'object' AND length(data::text) <= 1000));
COMMENT ON COLUMN cases.case_event.data IS 'Structured detail of an event (the assignee of an assignment). Covered by the hash when set.';

ALTER TABLE cases.outbox DROP CONSTRAINT outbox_event_type_check;
ALTER TABLE cases.outbox ADD CONSTRAINT outbox_event_type_check CHECK (event_type IN ('case.opened', 'case.transitioned', 'case.assigned'));

-- The hash with event data: the same bytes as the week-1 hash when there is no data.
CREATE FUNCTION cases.event_hash(p_prev bytea, p_case uuid, p_seq integer, p_at timestamptz, p_actor_kind text, p_actor uuid,
                                 p_transition text, p_from text, p_to text, p_reason text, p_note text, p_data jsonb) RETURNS bytea
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog
  AS $$ SELECT sha256(coalesce(p_prev, '\x'::bytea) || convert_to((jsonb_build_array(
           p_case, p_seq, to_char(p_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), p_actor_kind, p_actor,
           p_transition, p_from, p_to, p_reason, p_note)
           || CASE WHEN p_data IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(p_data) END)::text, 'UTF8')) $$;

CREATE OR REPLACE FUNCTION cases.verify_chain(p_case uuid) RETURNS boolean
  LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, cases AS $$
DECLARE
  v_prev bytea := NULL;
  v_n    integer := 0;
  e      record;
BEGIN
  FOR e IN SELECT * FROM cases.case_event WHERE case_id = p_case ORDER BY seq LOOP
    v_n := v_n + 1;
    IF e.seq <> v_n OR e.prev_hash IS DISTINCT FROM v_prev
       OR e.hash <> cases.event_hash(v_prev, e.case_id, e.seq, e.at, e.actor_kind, e.actor_id, e.transition, e.from_state, e.to_state, e.reason_code, e.note, e.data) THEN
      RETURN false;
    END IF;
    v_prev := e.hash;
  END LOOP;
  RETURN v_n > 0;
END $$;

-- Staff see the cases of their units only; the applicant sees their own (unchanged).
DROP POLICY case_visible ON cases.case;
CREATE POLICY case_visible ON cases.case FOR SELECT USING (
  (cases.current_tenant() IS NOT NULL AND tenant_id = cases.current_tenant() AND office_id = ANY (cases.current_units()))
  OR (cases.current_tenant() IS NULL AND applicant_id = cases.current_person()));
DROP POLICY task_tenant ON cases.task;
CREATE POLICY task_visible ON cases.task FOR SELECT USING (
  cases.current_tenant() IS NOT NULL AND EXISTS (SELECT 1 FROM cases.case c WHERE c.id = case_id));

-- The tenant administrator declares an office (an organisation unit the API has checked exists in the tenant) and
-- its jurisdictions. A jurisdiction already served by another active office of the tenant is refused, so routing
-- never has two answers. Cases already routed keep their office, so an office cannot drop a jurisdiction (or close)
-- while it still has open cases of it.
CREATE FUNCTION cases.set_office(p_unit uuid, p_name jsonb, p_jurisdictions text[], p_active boolean) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, cases AS $$
DECLARE
  v_tenant uuid := cases.current_tenant();
  v_clash  text;
BEGIN
  IF NOT cases.current_is_tenant_admin() THEN RAISE EXCEPTION 'tenant administrator only' USING ERRCODE = '42501'; END IF;
  IF coalesce(cardinality(p_jurisdictions), 0) = 0 THEN RAISE EXCEPTION 'an office serves at least one jurisdiction' USING ERRCODE = '22023'; END IF;
  -- One office change at a time per tenant, so two concurrent changes cannot both take the same jurisdiction.
  PERFORM pg_advisory_xact_lock(hashtextextended('cases.office:' || v_tenant::text, 0));
  IF EXISTS (SELECT 1 FROM cases.office o WHERE o.unit_id = p_unit AND o.tenant_id <> v_tenant) THEN
    RAISE EXCEPTION 'no such organisation unit' USING ERRCODE = '42704';
  END IF;
  -- An open case stays with its office until it closes: an office with open cases of a jurisdiction keeps serving it
  -- (moving open cases between offices is not built), so no case is left where nobody may act on it.
  SELECT c.jurisdiction INTO v_clash FROM cases.case c
   WHERE c.office_id = p_unit AND c.closed_at IS NULL AND (NOT p_active OR NOT (c.jurisdiction = ANY (p_jurisdictions))) LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'open cases of jurisdiction % are still with this office', v_clash USING ERRCODE = '55000';
  END IF;
  IF p_active THEN
    SELECT j INTO v_clash FROM cases.office o, unnest(o.jurisdictions) j
     WHERE o.tenant_id = v_tenant AND o.active AND o.unit_id <> p_unit AND j = ANY (p_jurisdictions) LIMIT 1;
    IF FOUND THEN RAISE EXCEPTION 'jurisdiction % is already served by another office', v_clash USING ERRCODE = '23505'; END IF;
  END IF;
  INSERT INTO cases.office (unit_id, tenant_id, name, jurisdictions, active, changed_by)
  VALUES (p_unit, v_tenant, p_name, (SELECT array_agg(DISTINCT j ORDER BY j) FROM unnest(p_jurisdictions) j), p_active, cases.current_person())
  ON CONFLICT (unit_id) DO UPDATE
    SET name = EXCLUDED.name, jurisdictions = EXCLUDED.jurisdictions, active = EXCLUDED.active,
        changed_by = EXCLUDED.changed_by, changed_at = now();
END $$;

-- A citizen opens a case; it is routed to the institution's office for the applicant's jurisdiction.
DROP FUNCTION cases.open_case(uuid, text, text, text, text, text, jsonb, text);
CREATE FUNCTION cases.open_case(p_tenant uuid, p_case_type text, p_case_type_version text, p_pack_digest text,
                                p_initial_state text, p_public_status text, p_intake jsonb, p_queue text, p_jurisdiction text)
  RETURNS TABLE (id uuid, reference text, version integer, submitted_at timestamptz, office_id uuid)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, cases AS $$
DECLARE
  v_person uuid := cases.current_person();
  v_office uuid;
  v_case   cases.case;
  v_at     timestamptz := clock_timestamp();
  v_hash   bytea;
BEGIN
  IF v_person IS NULL OR cases.current_tenant() IS NOT NULL THEN
    RAISE EXCEPTION 'a case is opened by a citizen for themself' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM cases.offering o WHERE o.tenant_id = p_tenant AND o.case_type = p_case_type AND o.active) THEN
    RAISE EXCEPTION 'this institution does not offer this case type' USING ERRCODE = '42704';
  END IF;
  SELECT o.unit_id INTO v_office FROM cases.office o WHERE o.tenant_id = p_tenant AND o.active AND p_jurisdiction = ANY (o.jurisdictions);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'this institution has no office for jurisdiction %', p_jurisdiction USING ERRCODE = '42704';
  END IF;
  -- At most 20 open cases per applicant and institution: a bound on abuse, not a business rule.
  IF (SELECT count(*) FROM cases.case c WHERE c.applicant_id = v_person AND c.tenant_id = p_tenant AND c.closed_at IS NULL) >= 20 THEN
    RAISE EXCEPTION 'too many open cases with this institution' USING ERRCODE = '54000';
  END IF;
  INSERT INTO cases.case (reference, tenant_id, applicant_id, case_type, case_type_version, pack_digest, state, public_status, intake,
                          submitted_at, updated_at, public_status_at, office_id, jurisdiction)
  VALUES (regexp_replace(upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 12)), '^(.{4})(.{4})(.{4})$', '\1-\2-\3'),
          p_tenant, v_person, p_case_type, p_case_type_version, p_pack_digest, p_initial_state, p_public_status, p_intake,
          v_at, v_at, v_at, v_office, p_jurisdiction)
  RETURNING * INTO v_case;
  v_hash := cases.event_hash(NULL, v_case.id, 1, v_at, 'applicant', v_person, 'open', NULL, p_initial_state, NULL, NULL, NULL);
  INSERT INTO cases.case_event (case_id, seq, at, actor_kind, actor_id, transition, from_state, to_state, prev_hash, hash)
  VALUES (v_case.id, 1, v_at, 'applicant', v_person, 'open', NULL, p_initial_state, NULL, v_hash);
  IF p_queue IS NOT NULL THEN
    INSERT INTO cases.task (case_id, tenant_id, queue, opened_seq, created_at) VALUES (v_case.id, p_tenant, p_queue, 1, v_at);
  END IF;
  INSERT INTO cases.outbox (event_type, case_id, seq, payload)
  VALUES ('case.opened', v_case.id, 1, jsonb_build_object('caseId', v_case.id, 'tenantId', p_tenant, 'caseType', p_case_type,
          'officeId', v_office, 'state', p_initial_state, 'publicStatus', p_public_status, 'seq', 1));
  RETURN QUERY SELECT v_case.id, v_case.reference, v_case.version, v_case.submitted_at, v_office;
END $$;

-- One step of the workflow. Week 2 adds: staff act only on cases of their units; an officer only on a case assigned
-- to them; a supervisor only on a case of an office they supervise. Four-eyes looks at the step that led to the
-- current state, so an assignment in between does not hide who proposed the decision.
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

-- P6-F3. Assignment. An officer of the case's office claims an unassigned case for themself; a supervisor of the office
-- assigns (or reassigns) it to a member of the office. That the assignee works in the office is checked by the API
-- against iam and in Cedar (rule W5); this function checks who may assign. Recorded as an event with the assignee in
-- its data, hash-chained like any other.
CREATE FUNCTION cases.assign_case(p_case uuid, p_expected_version integer, p_assignee uuid)
  RETURNS TABLE (version integer, seq integer, at timestamptz, kind text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, cases AS $$
DECLARE
  v_person uuid := cases.current_person();
  v_case   cases.case;
  v_last   cases.case_event;
  v_at     timestamptz := clock_timestamp();
  v_actor  text;
  v_kind   text;
  v_data   jsonb;
  v_hash   bytea;
BEGIN
  IF v_person IS NULL OR p_assignee IS NULL THEN RAISE EXCEPTION 'no caller or no assignee' USING ERRCODE = '42501'; END IF;
  SELECT * INTO v_case FROM cases.case c WHERE c.id = p_case FOR UPDATE;
  IF NOT FOUND OR cases.current_tenant() IS NULL OR v_case.tenant_id <> cases.current_tenant()
     OR v_case.office_id IS NULL OR NOT (v_case.office_id = ANY (cases.current_units())) THEN
    RAISE EXCEPTION 'case not found' USING ERRCODE = '42704';
  END IF;
  IF v_case.version <> p_expected_version OR v_case.closed_at IS NOT NULL THEN
    RAISE EXCEPTION 'the case has changed: version %, state %', v_case.version, v_case.state USING ERRCODE = '55000';
  END IF;
  IF p_assignee = v_person AND v_case.assignee IS NULL AND 'officer' = ANY (cases.current_actors()) THEN
    v_actor := 'officer'; v_kind := 'claim';
  ELSIF 'supervisor' = ANY (cases.current_actors()) AND v_case.office_id = ANY (cases.current_supervised()) THEN
    v_actor := 'supervisor'; v_kind := 'assign';
  ELSIF p_assignee = v_person AND 'officer' = ANY (cases.current_actors()) THEN
    RAISE EXCEPTION 'the case is already assigned' USING ERRCODE = '55000';
  ELSE
    RAISE EXCEPTION 'only a supervisor of the office assigns a case to someone else' USING ERRCODE = '42501';
  END IF;
  IF v_case.assignee IS NOT DISTINCT FROM p_assignee THEN
    RAISE EXCEPTION 'the case is already assigned to this person' USING ERRCODE = '55000';
  END IF;
  SELECT * INTO v_last FROM cases.case_event e WHERE e.case_id = p_case ORDER BY e.seq DESC LIMIT 1;
  v_data := jsonb_build_object('assignee', p_assignee, 'previous', v_case.assignee);
  v_hash := cases.event_hash(v_last.hash, p_case, v_last.seq + 1, v_at, v_actor, v_person, v_kind, v_case.state, v_case.state, NULL, NULL, v_data);
  INSERT INTO cases.case_event (case_id, seq, at, actor_kind, actor_id, transition, from_state, to_state, data, prev_hash, hash)
  VALUES (p_case, v_last.seq + 1, v_at, v_actor, v_person, v_kind, v_case.state, v_case.state, v_data, v_last.hash, v_hash);
  UPDATE cases.case c SET assignee = p_assignee, assigned_at = v_at, version = c.version + 1, updated_at = v_at WHERE c.id = p_case;
  INSERT INTO cases.outbox (event_type, case_id, seq, payload)
  VALUES ('case.assigned', p_case, v_last.seq + 1, jsonb_build_object('caseId', p_case, 'tenantId', v_case.tenant_id,
          'caseType', v_case.case_type, 'officeId', v_case.office_id, 'assignee', p_assignee, 'seq', v_last.seq + 1));
  RETURN QUERY SELECT v_case.version + 1, v_last.seq + 1, v_at, v_kind;
END $$;

-- P3-R2 on the engine: what the public status page may show for a reference, and to whom the one-time code goes (the
-- applicant, whose contact the identity-access module resolves). Exact reference only; no list, no search. The
-- status page's challenge flow answers the same whether or not the reference exists.
CREATE FUNCTION cases.status_by_reference(p_reference text)
  RETURNS TABLE (reference text, tenant_id uuid, applicant_id uuid, public_status text, since timestamptz, institution jsonb)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, cases AS $$
  SELECT c.reference, c.tenant_id, c.applicant_id, c.public_status, c.public_status_at, o.institution
    FROM cases.case c JOIN cases.offering o ON o.tenant_id = c.tenant_id AND o.case_type = c.case_type
   WHERE c.reference = p_reference
$$;

REVOKE ALL ON FUNCTION cases.set_office(uuid, jsonb, text[], boolean),
  cases.open_case(uuid, text, text, text, text, text, jsonb, text, text),
  cases.assign_case(uuid, integer, uuid),
  cases.status_by_reference(text),
  cases.event_hash(bytea, uuid, integer, timestamptz, text, uuid, text, text, text, text, text, jsonb) FROM PUBLIC;
GRANT SELECT ON cases.office TO civora_core_app;
GRANT EXECUTE ON FUNCTION cases.current_units(), cases.current_supervised(),
  cases.set_office(uuid, jsonb, text[], boolean),
  cases.open_case(uuid, text, text, text, text, text, jsonb, text, text),
  cases.assign_case(uuid, integer, uuid),
  cases.status_by_reference(text),
  cases.event_hash(bytea, uuid, integer, timestamptz, text, uuid, text, text, text, text, text, jsonb) TO civora_core_app;

-- Down Migration
DROP FUNCTION cases.status_by_reference(text);
DROP FUNCTION cases.assign_case(uuid, integer, uuid);
DROP FUNCTION cases.open_case(uuid, text, text, text, text, text, jsonb, text, text);
DROP FUNCTION cases.set_office(uuid, jsonb, text[], boolean);
DROP POLICY task_visible ON cases.task;
CREATE POLICY task_tenant ON cases.task FOR SELECT USING (cases.current_tenant() IS NOT NULL AND tenant_id = cases.current_tenant());
DROP POLICY case_visible ON cases.case;
CREATE POLICY case_visible ON cases.case FOR SELECT USING (
  (cases.current_tenant() IS NOT NULL AND tenant_id = cases.current_tenant())
  OR (cases.current_tenant() IS NULL AND applicant_id = cases.current_person()));

CREATE OR REPLACE FUNCTION cases.verify_chain(p_case uuid) RETURNS boolean
  LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, cases AS $$
DECLARE
  v_prev bytea := NULL;
  v_n    integer := 0;
  e      record;
BEGIN
  FOR e IN SELECT * FROM cases.case_event WHERE case_id = p_case ORDER BY seq LOOP
    v_n := v_n + 1;
    IF e.seq <> v_n OR e.prev_hash IS DISTINCT FROM v_prev
       OR e.hash <> cases.event_hash(v_prev, e.case_id, e.seq, e.at, e.actor_kind, e.actor_id, e.transition, e.from_state, e.to_state, e.reason_code, e.note) THEN
      RETURN false;
    END IF;
    v_prev := e.hash;
  END LOOP;
  RETURN v_n > 0;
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
  v_at     timestamptz := clock_timestamp();
  v_hash   bytea;
BEGIN
  IF v_person IS NULL THEN RAISE EXCEPTION 'no caller' USING ERRCODE = '42501'; END IF;
  SELECT * INTO v_case FROM cases.case c WHERE c.id = p_case FOR UPDATE;
  IF NOT FOUND
     OR (p_actor = 'applicant' AND (cases.current_tenant() IS NOT NULL OR v_case.applicant_id <> v_person))
     OR (p_actor IN ('officer', 'supervisor') AND (cases.current_tenant() IS NULL OR v_case.tenant_id <> cases.current_tenant()))
     OR p_actor NOT IN ('applicant', 'officer', 'supervisor') THEN
    RAISE EXCEPTION 'case not found' USING ERRCODE = '42704';
  END IF;
  IF p_actor IN ('officer', 'supervisor') AND NOT (p_actor = ANY (cases.current_actors())) THEN
    RAISE EXCEPTION 'the caller is not a case %', p_actor USING ERRCODE = '42501';
  END IF;
  IF v_case.version <> p_expected_version OR v_case.state <> p_from OR v_case.closed_at IS NOT NULL THEN
    RAISE EXCEPTION 'the case has changed: version %, state %', v_case.version, v_case.state USING ERRCODE = '55000';
  END IF;
  SELECT * INTO v_last FROM cases.case_event e WHERE e.case_id = p_case ORDER BY e.seq DESC LIMIT 1;
  IF p_actor = 'supervisor' AND v_last.actor_id = v_person THEN
    RAISE EXCEPTION 'four-eyes: a supervisor cannot confirm their own step' USING ERRCODE = '42501';
  END IF;
  v_hash := cases.event_hash(v_last.hash, p_case, v_last.seq + 1, v_at, p_actor, v_person, p_transition, p_from, p_to, p_reason, p_note);
  INSERT INTO cases.case_event (case_id, seq, at, actor_kind, actor_id, transition, from_state, to_state, reason_code, note, prev_hash, hash)
  VALUES (p_case, v_last.seq + 1, v_at, p_actor, v_person, p_transition, p_from, p_to, p_reason, p_note, v_last.hash, v_hash);
  UPDATE cases.case c SET state = p_to, public_status = p_public_status, version = c.version + 1, updated_at = v_at,
         closed_at = CASE WHEN p_final THEN v_at END
   WHERE c.id = p_case;
  UPDATE cases.task t SET state = 'done', closed_seq = v_last.seq + 1, closed_at = v_at WHERE t.case_id = p_case AND t.state = 'open';
  IF p_queue IS NOT NULL AND NOT p_final THEN
    INSERT INTO cases.task (case_id, tenant_id, queue, opened_seq, created_at) VALUES (p_case, v_case.tenant_id, p_queue, v_last.seq + 1, v_at);
  END IF;
  INSERT INTO cases.outbox (event_type, case_id, seq, payload)
  VALUES ('case.transitioned', p_case, v_last.seq + 1, jsonb_build_object('caseId', p_case, 'tenantId', v_case.tenant_id,
          'caseType', v_case.case_type, 'transition', p_transition, 'state', p_to, 'publicStatus', p_public_status, 'seq', v_last.seq + 1));
  RETURN QUERY SELECT v_case.version + 1, v_last.seq + 1, v_at;
END $$;

-- The old open_case needs the case table as it was (it inserts with RETURNING * into cases.case), so the columns go first.
DROP FUNCTION cases.event_hash(bytea, uuid, integer, timestamptz, text, uuid, text, text, text, text, text, jsonb);
ALTER TABLE cases.outbox DROP CONSTRAINT outbox_event_type_check;
ALTER TABLE cases.outbox ADD CONSTRAINT outbox_event_type_check CHECK (event_type IN ('case.opened', 'case.transitioned'));
-- An event with data cannot be represented in the week-1 table: refuse to go down rather than lose it.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM cases.case_event WHERE data IS NOT NULL) THEN
    RAISE EXCEPTION 'case events with data exist (assignments); going below week 2 would lose them' USING ERRCODE = '55000';
  END IF;
END $$;
ALTER TABLE cases.case_event DROP COLUMN data;
ALTER TABLE cases.case DROP CONSTRAINT case_assignment_pair, DROP CONSTRAINT case_office_pair,
  DROP COLUMN public_status_at, DROP COLUMN assigned_at, DROP COLUMN assignee, DROP COLUMN jurisdiction, DROP COLUMN office_id;
DROP TABLE cases.office;
DROP FUNCTION cases.current_supervised();
DROP FUNCTION cases.current_units();

CREATE FUNCTION cases.open_case(p_tenant uuid, p_case_type text, p_case_type_version text, p_pack_digest text,
                                p_initial_state text, p_public_status text, p_intake jsonb, p_queue text)
  RETURNS TABLE (id uuid, reference text, version integer, submitted_at timestamptz)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, cases AS $$
DECLARE
  v_person uuid := cases.current_person();
  v_case   cases.case;
  v_at     timestamptz := clock_timestamp();
  v_hash   bytea;
BEGIN
  IF v_person IS NULL OR cases.current_tenant() IS NOT NULL THEN
    RAISE EXCEPTION 'a case is opened by a citizen for themself' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM cases.offering o WHERE o.tenant_id = p_tenant AND o.case_type = p_case_type AND o.active) THEN
    RAISE EXCEPTION 'this institution does not offer this case type' USING ERRCODE = '42704';
  END IF;
  IF (SELECT count(*) FROM cases.case c WHERE c.applicant_id = v_person AND c.tenant_id = p_tenant AND c.closed_at IS NULL) >= 20 THEN
    RAISE EXCEPTION 'too many open cases with this institution' USING ERRCODE = '54000';
  END IF;
  INSERT INTO cases.case (reference, tenant_id, applicant_id, case_type, case_type_version, pack_digest, state, public_status, intake, submitted_at, updated_at)
  VALUES (regexp_replace(upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 12)), '^(.{4})(.{4})(.{4})$', '\1-\2-\3'),
          p_tenant, v_person, p_case_type, p_case_type_version, p_pack_digest, p_initial_state, p_public_status, p_intake, v_at, v_at)
  RETURNING * INTO v_case;
  v_hash := cases.event_hash(NULL, v_case.id, 1, v_at, 'applicant', v_person, 'open', NULL, p_initial_state, NULL, NULL);
  INSERT INTO cases.case_event (case_id, seq, at, actor_kind, actor_id, transition, from_state, to_state, prev_hash, hash)
  VALUES (v_case.id, 1, v_at, 'applicant', v_person, 'open', NULL, p_initial_state, NULL, v_hash);
  IF p_queue IS NOT NULL THEN
    INSERT INTO cases.task (case_id, tenant_id, queue, opened_seq, created_at) VALUES (v_case.id, p_tenant, p_queue, 1, v_at);
  END IF;
  INSERT INTO cases.outbox (event_type, case_id, seq, payload)
  VALUES ('case.opened', v_case.id, 1, jsonb_build_object('caseId', v_case.id, 'tenantId', p_tenant, 'caseType', p_case_type,
          'state', p_initial_state, 'publicStatus', p_public_status, 'seq', 1));
  RETURN QUERY SELECT v_case.id, v_case.reference, v_case.version, v_case.submitted_at;
END $$;
REVOKE ALL ON FUNCTION cases.open_case(uuid, text, text, text, text, text, jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cases.open_case(uuid, text, text, text, text, text, jsonb, text) TO civora_core_app;
