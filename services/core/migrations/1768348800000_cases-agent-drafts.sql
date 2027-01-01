-- Up Migration
-- Phase 10 work package 12 (P10-WAI, ADR-026): drafts an officer asks an AI agent for, on one document of a case. The
-- agent has no database access and is not a person here: the API checks its token and Cedar (agents.cedar), and these
-- functions check the same facts again. Every act is in the case's hash-chained history: asked (the officer), read and
-- proposed (system, naming the agent and for whom), reviewed (the officer). The history holds no value of a document.
-- PROPOSED (P10-PV24): a request lasts 30 minutes, a proposal waits for 7 days, 10 requests per document.

CREATE TABLE cases.draft_request (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  case_id          uuid NOT NULL REFERENCES cases.case (id),
  tenant_id        uuid NOT NULL,
  document_id      uuid NOT NULL REFERENCES cases.case_document (id),
  agent            text NOT NULL CHECK (agent ~ '^[a-z][a-z0-9-]{1,39}$'),
  requested_by     uuid NOT NULL,
  requested_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at       timestamptz NOT NULL,
  state            text NOT NULL DEFAULT 'requested' CHECK (state IN ('requested', 'proposed', 'failed', 'accepted', 'rejected')),
  read_at          timestamptz,
  proposed_at      timestamptz,
  proposal         jsonb CHECK (length(proposal::text) <= 20000),
  proposal_sha256  bytea CHECK (length(proposal_sha256) = 32),
  failure          text CHECK (failure ~ '^[a-z][a-z0-9-]{1,39}$'),
  reviewed_by      uuid,
  reviewed_at      timestamptz,
  review           jsonb CHECK (length(review::text) <= 2000),
  CHECK ((state = 'failed') = (failure IS NOT NULL)),
  CHECK ((state IN ('accepted', 'rejected')) = (reviewed_at IS NOT NULL AND reviewed_by IS NOT NULL AND review IS NOT NULL)),
  CHECK ((state IN ('proposed', 'accepted', 'rejected')) = (proposal_sha256 IS NOT NULL)),
  -- The values read from the document are personal data (T1): they go with the review.
  CHECK (proposal IS NULL OR state = 'proposed')
);
COMMENT ON TABLE cases.draft_request IS 'P10-WAI, ADR-026. A draft an officer asked an AI agent for. The proposal (T1) is deleted when it is reviewed or lapses; its digest and the verdict per field stay.';
CREATE UNIQUE INDEX draft_one_pending_per_document ON cases.draft_request (document_id, agent) WHERE state IN ('requested', 'proposed');
CREATE INDEX ON cases.draft_request (case_id, requested_at);
CREATE INDEX ON cases.draft_request (tenant_id, agent, requested_at) WHERE state = 'requested';
ALTER TABLE cases.draft_request ENABLE ROW LEVEL SECURITY;
-- Staff who may see the case. Never the applicant, never an agent (no person, no office: an agent goes through the functions).
CREATE POLICY draft_visible_to_staff ON cases.draft_request FOR SELECT USING (
  cases.current_tenant() IS NOT NULL AND EXISTS (SELECT 1 FROM cases.case c WHERE c.id = case_id));
GRANT SELECT ON cases.draft_request TO civora_core_app;

-- One event in the case's history for an act on a draft. The case is locked by the caller. Not a step: no state, no version.
CREATE FUNCTION cases.draft_event(p_case cases.case, p_actor uuid, p_transition text, p_data jsonb) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, cases AS $$
DECLARE
  v_last cases.case_event;
  v_at   timestamptz := clock_timestamp();
  v_kind text := CASE WHEN p_actor IS NULL THEN 'system' ELSE 'officer' END;
BEGIN
  SELECT * INTO v_last FROM cases.case_event e WHERE e.case_id = p_case.id ORDER BY e.seq DESC LIMIT 1;
  INSERT INTO cases.case_event (case_id, seq, at, actor_kind, actor_id, transition, from_state, to_state, data, prev_hash, hash)
  VALUES (p_case.id, v_last.seq + 1, v_at, v_kind, p_actor, p_transition, p_case.state, p_case.state, p_data, v_last.hash,
          cases.event_hash(v_last.hash, p_case.id, v_last.seq + 1, v_at, v_kind, p_actor, p_transition, p_case.state, p_case.state, NULL, NULL, p_data));
END $$;

-- The open case of this officer, locked; "not found" for a case they may not see.
CREATE FUNCTION cases.officer_case(p_case uuid) RETURNS cases.case
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, cases AS $$
DECLARE
  v_case cases.case;
BEGIN
  SELECT * INTO v_case FROM cases.case c WHERE c.id = p_case FOR UPDATE;
  IF NOT FOUND OR cases.current_person() IS NULL OR cases.current_tenant() IS NULL OR v_case.tenant_id <> cases.current_tenant()
     OR v_case.office_id IS NULL OR NOT (v_case.office_id = ANY (cases.current_units())) THEN
    RAISE EXCEPTION 'case not found' USING ERRCODE = '42704';
  END IF;
  IF NOT ('officer' = ANY (cases.current_actors())) OR v_case.assignee IS DISTINCT FROM cases.current_person() THEN
    RAISE EXCEPTION 'only the officer the case is assigned to can do this' USING ERRCODE = '42501';
  END IF;
  IF v_case.closed_at IS NOT NULL THEN RAISE EXCEPTION 'the case is closed' USING ERRCODE = '55000'; END IF;
  RETURN v_case;
END $$;

CREATE FUNCTION cases.request_draft(p_case uuid, p_document uuid, p_agent text) RETURNS TABLE (id uuid, expires_at timestamptz)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, cases AS $$
#variable_conflict use_column
DECLARE
  v_case cases.case := cases.officer_case(p_case);
  v_id   uuid;
  v_exp  timestamptz := clock_timestamp() + interval '30 minutes';
BEGIN
  IF NOT EXISTS (SELECT 1 FROM cases.case_document d WHERE d.id = p_document AND d.case_id = p_case AND d.scan_status = 'clean') THEN
    RAISE EXCEPTION 'document not found' USING ERRCODE = '42704';
  END IF;
  IF (SELECT count(*) FROM cases.draft_request r WHERE r.document_id = p_document) >= 10 THEN
    RAISE EXCEPTION 'too many drafts asked for on this document' USING ERRCODE = '54000';
  END IF;
  -- A request or a proposal that lapsed does not stop a new one; its values go.
  UPDATE cases.draft_request r SET state = 'failed', failure = 'expired', proposal = NULL, proposal_sha256 = NULL
   WHERE r.document_id = p_document AND r.agent = p_agent AND r.state IN ('requested', 'proposed') AND r.expires_at <= clock_timestamp();
  INSERT INTO cases.draft_request (case_id, tenant_id, document_id, agent, requested_by, expires_at)
  VALUES (p_case, v_case.tenant_id, p_document, p_agent, cases.current_person(), v_exp) RETURNING draft_request.id INTO v_id;
  PERFORM cases.draft_event(v_case, cases.current_person(), 'draft-requested', jsonb_build_object('draftId', v_id, 'documentId', p_document, 'agent', p_agent));
  RETURN QUERY SELECT v_id, v_exp;
END $$;

-- What an agent of an institution was asked and has not answered: the oldest first. No personal data.
CREATE FUNCTION cases.agent_open_drafts(p_tenant uuid, p_agent text, p_limit integer)
  RETURNS TABLE (id uuid, document_code text, media_type text, size_bytes integer, requested_at timestamptz)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, cases AS $$
  SELECT r.id, d.document_code, d.media_type, d.size_bytes, r.requested_at
    FROM cases.draft_request r JOIN cases.case_document d ON d.id = r.document_id JOIN cases.case c ON c.id = r.case_id
   WHERE r.tenant_id = p_tenant AND r.agent = p_agent AND r.state = 'requested' AND r.expires_at > clock_timestamp()
     AND c.closed_at IS NULL AND c.assignee = r.requested_by
   ORDER BY r.requested_at LIMIT least(greatest(p_limit, 1), 20) $$;

-- The facts the API decides with (agents.cedar). Nothing for another institution's or another agent's request.
CREATE FUNCTION cases.agent_draft(p_tenant uuid, p_agent text, p_id uuid)
  RETURNS TABLE (id uuid, case_id uuid, tenant_id uuid, office_id uuid, jurisdiction text, assignee uuid, requested_by uuid, open boolean,
                 document_id uuid, document_code text, object_key text, media_type text, sha256 bytea)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, cases AS $$
  SELECT r.id, c.id, c.tenant_id, c.office_id, c.jurisdiction, c.assignee, r.requested_by,
         r.state = 'requested' AND r.expires_at > clock_timestamp() AND c.closed_at IS NULL, d.id, d.document_code, d.object_key, d.media_type, d.sha256
    FROM cases.draft_request r JOIN cases.case c ON c.id = r.case_id JOIN cases.case_document d ON d.id = r.document_id
   WHERE r.id = p_id AND r.tenant_id = p_tenant AND r.agent = p_agent $$;

-- An act of the agent on an open request: 'read', 'proposed' or 'failed'. The case is locked first, as everywhere.
CREATE FUNCTION cases.agent_act(p_tenant uuid, p_agent text, p_id uuid, p_act text, p_proposal jsonb, p_failure text) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, cases AS $$
DECLARE
  v_case  cases.case;
  v_draft cases.draft_request;
  v_data  jsonb;
  v_sha   bytea;
BEGIN
  SELECT c.* INTO v_case FROM cases.case c JOIN cases.draft_request r ON r.case_id = c.id
   WHERE r.id = p_id AND r.tenant_id = p_tenant AND c.tenant_id = p_tenant AND r.agent = p_agent FOR UPDATE OF c;
  IF NOT FOUND THEN RAISE EXCEPTION 'draft not found' USING ERRCODE = '42704'; END IF;
  SELECT * INTO v_draft FROM cases.draft_request r WHERE r.id = p_id FOR UPDATE;
  IF v_draft.state <> 'requested' OR v_draft.expires_at <= clock_timestamp() OR v_case.closed_at IS NOT NULL
     OR v_case.assignee IS DISTINCT FROM v_draft.requested_by THEN
    RAISE EXCEPTION 'the request is no longer open' USING ERRCODE = '55000';
  END IF;
  v_data := jsonb_build_object('draftId', p_id, 'documentId', v_draft.document_id, 'agent', p_agent, 'onBehalfOf', v_draft.requested_by);
  IF p_act = 'read' THEN
    IF v_draft.read_at IS NOT NULL THEN RETURN; END IF; -- one event for a request, however often it is read in its 30 minutes
    UPDATE cases.draft_request r SET read_at = clock_timestamp() WHERE r.id = p_id;
    PERFORM cases.draft_event(v_case, NULL, 'draft-document-read', v_data);
  ELSIF v_draft.read_at IS NULL THEN
    RAISE EXCEPTION 'the document was not read' USING ERRCODE = '55000';
  ELSIF p_act = 'proposed' AND p_proposal IS NOT NULL THEN
    v_sha := sha256(convert_to(p_proposal::text, 'UTF8'));
    UPDATE cases.draft_request r SET state = 'proposed', proposed_at = clock_timestamp(), proposal = p_proposal, proposal_sha256 = v_sha,
           expires_at = clock_timestamp() + interval '7 days' WHERE r.id = p_id;
    PERFORM cases.draft_event(v_case, NULL, 'draft-proposed', v_data || jsonb_build_object('proposalSha256', encode(v_sha, 'hex')));
  ELSIF p_act = 'failed' AND p_failure IS NOT NULL THEN
    UPDATE cases.draft_request r SET state = 'failed', failure = p_failure WHERE r.id = p_id;
    PERFORM cases.draft_event(v_case, NULL, 'draft-failed', v_data || jsonb_build_object('failure', p_failure));
  ELSE
    RAISE EXCEPTION 'unknown act' USING ERRCODE = '22023';
  END IF;
END $$;

-- The officer's verdict, field by field and without values. The values read from the document are deleted here.
CREATE FUNCTION cases.review_draft(p_case uuid, p_id uuid, p_outcome text, p_review jsonb) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, cases AS $$
DECLARE
  v_case  cases.case := cases.officer_case(p_case);
  v_draft cases.draft_request;
BEGIN
  SELECT * INTO v_draft FROM cases.draft_request r WHERE r.id = p_id AND r.case_id = p_case FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'draft not found' USING ERRCODE = '42704'; END IF;
  IF v_draft.state <> 'proposed' OR v_draft.expires_at <= clock_timestamp() THEN RAISE EXCEPTION 'there is no draft to review' USING ERRCODE = '55000'; END IF;
  IF p_outcome NOT IN ('accepted', 'rejected') THEN RAISE EXCEPTION 'unknown outcome' USING ERRCODE = '22023'; END IF;
  UPDATE cases.draft_request r SET state = p_outcome, reviewed_by = cases.current_person(), reviewed_at = clock_timestamp(), review = p_review, proposal = NULL WHERE r.id = p_id;
  PERFORM cases.draft_event(v_case, cases.current_person(), 'draft-reviewed', jsonb_build_object('draftId', p_id, 'documentId', v_draft.document_id,
    'agent', v_draft.agent, 'onBehalfOf', v_draft.requested_by, 'proposalSha256', encode(v_draft.proposal_sha256, 'hex'), 'outcome', p_outcome, 'fields', p_review));
END $$;

-- Proposals nobody reviewed in time lose their values (run with the deadline sweep).
CREATE FUNCTION cases.lapse_drafts(p_limit integer) RETURNS integer
  LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, cases AS $$
  WITH due AS (SELECT r.id FROM cases.draft_request r WHERE r.state IN ('requested', 'proposed') AND r.expires_at <= clock_timestamp()
                ORDER BY r.expires_at LIMIT least(greatest(p_limit, 1), 1000) FOR UPDATE SKIP LOCKED),
       done AS (UPDATE cases.draft_request r SET state = 'failed', failure = 'expired', proposal = NULL, proposal_sha256 = NULL FROM due WHERE r.id = due.id RETURNING 1)
  SELECT count(*)::integer FROM done $$;

-- Four-eyes (P6-SEC2): asking for or reviewing a draft is not a step on the case. Without this, a supervisor whose own
-- step is waiting could confirm it once a colleague had asked for a draft. The function is otherwise unchanged.
DO $$
DECLARE
  v_def text := pg_get_functiondef('cases.apply_transition(uuid, integer, text, text, text, text, text, boolean, text, text, text)'::regprocedure);
  v_new text := replace(v_def, $q$('claim', 'assign', 'document-added', 'document-refused')$q$, $q$('claim', 'assign', 'document-added', 'document-refused', 'draft-requested', 'draft-reviewed')$q$);
BEGIN
  IF v_new = v_def THEN RAISE EXCEPTION 'cases.apply_transition: the four-eyes list was not found'; END IF;
  EXECUTE v_new;
END $$;

REVOKE ALL ON FUNCTION cases.draft_event(cases.case, uuid, text, jsonb), cases.officer_case(uuid), cases.request_draft(uuid, uuid, text),
  cases.agent_open_drafts(uuid, text, integer), cases.agent_draft(uuid, text, uuid), cases.agent_act(uuid, text, uuid, text, jsonb, text),
  cases.review_draft(uuid, uuid, text, jsonb), cases.lapse_drafts(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cases.request_draft(uuid, uuid, text), cases.agent_open_drafts(uuid, text, integer), cases.agent_draft(uuid, text, uuid),
  cases.agent_act(uuid, text, uuid, text, jsonb, text), cases.review_draft(uuid, uuid, text, jsonb), cases.lapse_drafts(integer) TO civora_core_app;

-- Down Migration
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM cases.draft_request) THEN
    RAISE EXCEPTION 'cases.draft_request is not empty: export it before removing it' USING ERRCODE = '55000';
  END IF;
END $$;
DO $$ BEGIN
  EXECUTE replace(pg_get_functiondef('cases.apply_transition(uuid, integer, text, text, text, text, text, boolean, text, text, text)'::regprocedure),
    $q$, 'draft-requested', 'draft-reviewed')$q$, ')');
END $$;
DROP FUNCTION cases.lapse_drafts(integer);
DROP FUNCTION cases.review_draft(uuid, uuid, text, jsonb);
DROP FUNCTION cases.agent_act(uuid, text, uuid, text, jsonb, text);
DROP FUNCTION cases.agent_draft(uuid, text, uuid);
DROP FUNCTION cases.agent_open_drafts(uuid, text, integer);
DROP FUNCTION cases.request_draft(uuid, uuid, text);
DROP FUNCTION cases.officer_case(uuid);
DROP FUNCTION cases.draft_event(cases.case, uuid, text, jsonb);
DROP TABLE cases.draft_request;
