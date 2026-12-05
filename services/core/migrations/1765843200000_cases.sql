-- Up Migration
-- Phase 6, week 1 (P6-DB1..DB4, P6-A1, P6-A3, P6-SEC1, P6-SEC5): requests and their processing, in schema cases.
-- Owner: cases module (ADR-001). No foreign key into another module's schema: a person and a tenant are the uuids the
-- identity-access module gives them. Tier T1: the intake form and the notes are personal data (ADR-003).
--
-- The workflow itself (which transitions exist, who may take them) is data in the country pack, decided by the engine
-- in @civora/country-packs (P6-A2). The database records what the engine decided and guards what it can on its own:
--   * tenant isolation (ADR-016): a staff caller sees and acts on its own tenant's cases only (app.tenant_id);
--   * an applicant sees and acts on their own cases only (app.person_id, no tenant);
--   * the actor kind must be one the verified token allows (app.case_actors, set by the API from realm roles);
--   * optimistic concurrency: a transition names the version and state it starts from;
--   * four-eyes: a supervisor transition cannot follow the same person's own transition;
--   * every change appends an event to a hash chain (append-only, enforced by trigger) and an outbox row (ADR-008),
--     in the same transaction.
-- The application role civora_core_app owns nothing and is NOBYPASSRLS; it reads through row-level security and
-- writes only through the SECURITY DEFINER functions below.

CREATE SCHEMA cases;
COMMENT ON SCHEMA cases IS 'cases module (Phase 6): case offerings, cases, append-only hash-chained case events, documents, tasks, outbox. Owner: cases only (ADR-001). Tier T1.';

CREATE FUNCTION cases.current_person() RETURNS uuid
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT nullif(current_setting('app.person_id', true), '')::uuid $$;
CREATE FUNCTION cases.current_tenant() RETURNS uuid
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT nullif(current_setting('app.tenant_id', true), '')::uuid $$;
CREATE FUNCTION cases.current_is_tenant_admin() RETURNS boolean
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT coalesce(current_setting('app.tenant_admin', true), '') = 'true' AND cases.current_tenant() IS NOT NULL $$;
-- The staff actor kinds the verified token grants ('officer', 'supervisor'), comma-separated; empty for a citizen.
CREATE FUNCTION cases.current_actors() RETURNS text[]
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT coalesce(string_to_array(nullif(current_setting('app.case_actors', true), ''), ','), '{}'::text[]) $$;

-- Which case types an institution accepts, and the name it is shown under (there is no tenant registry yet).
CREATE TABLE cases.offering (
  tenant_id    uuid NOT NULL,
  case_type    text NOT NULL CHECK (case_type ~ '^CT-[A-Z]{2}-[A-Z0-9]+(-[A-Z0-9]+){1,5}$'),
  institution  jsonb NOT NULL CHECK (institution ?& ARRAY['ar', 'fr', 'en'] AND length(institution::text) <= 1000),
  active       boolean NOT NULL DEFAULT true,
  changed_by   uuid NOT NULL,
  changed_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, case_type)
);
COMMENT ON TABLE cases.offering IS 'Case types an institution (tenant) accepts. Public: no personal data. Changed by the tenant administrator only.';

-- P6-DB1. A case: one request by one applicant to one institution, under the case type version it was opened with.
CREATE TABLE cases.case (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reference          text NOT NULL UNIQUE CHECK (reference ~ '^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$'),
  tenant_id          uuid NOT NULL,
  applicant_id       uuid NOT NULL,
  case_type          text NOT NULL,
  case_type_version  text NOT NULL CHECK (case_type_version ~ '^\d+\.\d+\.\d+$'),
  pack_digest        text NOT NULL CHECK (pack_digest ~ '^[0-9a-f]{64}$'),
  state              text NOT NULL CHECK (state ~ '^[a-z][a-z0-9-]{1,39}$'),
  public_status      text NOT NULL CHECK (public_status IN ('received', 'in-analysis', 'information-requested', 'decided')),
  version            integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  intake             jsonb NOT NULL CHECK (jsonb_typeof(intake) = 'object' AND length(intake::text) <= 16384),
  submitted_at       timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  closed_at          timestamptz,
  FOREIGN KEY (tenant_id, case_type) REFERENCES cases.offering (tenant_id, case_type)
);
COMMENT ON TABLE cases.case IS 'P6-DB1. Cases. The intake is personal data (T1). case_type_version and pack_digest freeze what the case was opened under (ADR-017).';
CREATE INDEX ON cases.case (tenant_id, public_status, submitted_at);
CREATE INDEX ON cases.case (applicant_id, submitted_at DESC);

-- P6-DB2. Every change of a case, in order, hash-chained (P6-SEC5). Never updated or deleted.
CREATE TABLE cases.case_event (
  case_id      uuid NOT NULL REFERENCES cases.case (id),
  seq          integer NOT NULL CHECK (seq >= 1),
  at           timestamptz NOT NULL,
  actor_kind   text NOT NULL CHECK (actor_kind IN ('applicant', 'officer', 'supervisor', 'system')),
  actor_id     uuid,
  transition   text NOT NULL CHECK (transition ~ '^[a-z][a-z0-9-]{1,39}$'),
  from_state   text,
  to_state     text NOT NULL,
  reason_code  text CHECK (reason_code ~ '^[a-z][a-z0-9-]{1,39}$'),
  note         text CHECK (length(note) BETWEEN 1 AND 2000),
  prev_hash    bytea CHECK (length(prev_hash) = 32),
  hash         bytea NOT NULL CHECK (length(hash) = 32),
  PRIMARY KEY (case_id, seq),
  CHECK ((seq = 1) = (prev_hash IS NULL)),
  CHECK ((seq = 1) = (from_state IS NULL)),
  CHECK ((actor_kind = 'system') = (actor_id IS NULL))
);
COMMENT ON TABLE cases.case_event IS 'P6-DB2. Append-only, hash-chained case history (P6-SEC5): hash = sha256(prev_hash || canonical event). Notes are internal, never shown to the applicant.';

CREATE FUNCTION cases.refuse_change() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  RAISE EXCEPTION 'cases.case_event is append-only' USING ERRCODE = '55000';
END $$;
CREATE TRIGGER case_event_append_only BEFORE UPDATE OR DELETE ON cases.case_event FOR EACH ROW EXECUTE FUNCTION cases.refuse_change();
CREATE TRIGGER case_event_no_truncate BEFORE TRUNCATE ON cases.case_event FOR EACH STATEMENT EXECUTE FUNCTION cases.refuse_change();

-- The canonical bytes an event's hash covers. Timestamps in UTC so the hash does not depend on the session time zone.
CREATE FUNCTION cases.event_hash(p_prev bytea, p_case uuid, p_seq integer, p_at timestamptz, p_actor_kind text, p_actor uuid,
                                 p_transition text, p_from text, p_to text, p_reason text, p_note text) RETURNS bytea
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog
  AS $$ SELECT sha256(coalesce(p_prev, '\x'::bytea) || convert_to(jsonb_build_array(
           p_case, p_seq, to_char(p_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), p_actor_kind, p_actor,
           p_transition, p_from, p_to, p_reason, p_note)::text, 'UTF8')) $$;

-- P6-DB3. Documents attached to a case (P6-F2). Written from week 3, after the malware scan (P6-SEC4); the object
-- itself is in object storage (ADR-020), only its key and digest are here.
CREATE TABLE cases.case_document (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  case_id        uuid NOT NULL REFERENCES cases.case (id),
  document_code  text NOT NULL CHECK (document_code ~ '^[a-z][a-z0-9-]{1,39}$'),
  object_key     text NOT NULL UNIQUE CHECK (length(object_key) BETWEEN 1 AND 512),
  media_type     text NOT NULL CHECK (media_type IN ('application/pdf', 'image/jpeg', 'image/png')),
  size_bytes     integer NOT NULL CHECK (size_bytes BETWEEN 1 AND 20971520),
  sha256         bytea NOT NULL CHECK (length(sha256) = 32),
  scan_status    text NOT NULL DEFAULT 'pending' CHECK (scan_status IN ('pending', 'clean', 'refused')),
  uploaded_by    uuid NOT NULL,
  uploaded_at    timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE cases.case_document IS 'P6-DB3. Case documents: object key, digest, scan status. No upload path until week 3 (malware scanning, P6-SEC4).';
CREATE INDEX ON cases.case_document (case_id);

-- P6-DB4. The work a case is waiting for, and whose turn it is: the officers', a supervisor's or the applicant's.
-- Assignment and queues build on it in week 2 (P6-F3).
CREATE TABLE cases.task (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  case_id       uuid NOT NULL REFERENCES cases.case (id),
  tenant_id     uuid NOT NULL,
  queue         text NOT NULL CHECK (queue IN ('officer', 'supervisor', 'applicant')),
  state         text NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'done')),
  opened_seq    integer NOT NULL,
  closed_seq    integer,
  created_at    timestamptz NOT NULL DEFAULT now(),
  closed_at     timestamptz,
  CHECK ((state = 'done') = (closed_at IS NOT NULL AND closed_seq IS NOT NULL))
);
COMMENT ON TABLE cases.task IS 'P6-DB4. One open task per case at most: whose turn it is. Closed by the next transition.';
CREATE UNIQUE INDEX task_one_open_per_case ON cases.task (case_id) WHERE state = 'open';
CREATE INDEX ON cases.task (tenant_id, queue) WHERE state = 'open';

-- P6-A3, ADR-008. Events for other modules (notifications, the status page), written in the same transaction as the
-- change. References only, no personal data. Published at least once by the relay (week 6); consumers are idempotent.
CREATE TABLE cases.outbox (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_type    text NOT NULL CHECK (event_type IN ('case.opened', 'case.transitioned')),
  case_id       uuid NOT NULL,
  seq           integer NOT NULL,
  payload       jsonb NOT NULL CHECK (length(payload::text) <= 2000),
  created_at    timestamptz NOT NULL DEFAULT now(),
  published_at  timestamptz,
  attempts      integer NOT NULL DEFAULT 0,
  UNIQUE (case_id, seq)
);
COMMENT ON TABLE cases.outbox IS 'Transactional outbox (ADR-008, P6-A3). Payload: case id, tenant, case type, state, public status, sequence. No intake data, no notes.';
CREATE INDEX ON cases.outbox (id) WHERE published_at IS NULL;

ALTER TABLE cases.case          ENABLE ROW LEVEL SECURITY;
ALTER TABLE cases.case_event    ENABLE ROW LEVEL SECURITY;
ALTER TABLE cases.case_document ENABLE ROW LEVEL SECURITY;
ALTER TABLE cases.task          ENABLE ROW LEVEL SECURITY;
ALTER TABLE cases.outbox        ENABLE ROW LEVEL SECURITY;
ALTER TABLE cases.offering      ENABLE ROW LEVEL SECURITY;
-- Staff of the case's tenant, or the applicant acting as a citizen (no tenant in the request).
CREATE POLICY case_visible ON cases.case FOR SELECT USING (
  (cases.current_tenant() IS NOT NULL AND tenant_id = cases.current_tenant())
  OR (cases.current_tenant() IS NULL AND applicant_id = cases.current_person()));
CREATE POLICY case_event_visible ON cases.case_event FOR SELECT USING (EXISTS (SELECT 1 FROM cases.case c WHERE c.id = case_id));
CREATE POLICY case_document_visible ON cases.case_document FOR SELECT USING (EXISTS (SELECT 1 FROM cases.case c WHERE c.id = case_id));
CREATE POLICY task_tenant ON cases.task FOR SELECT USING (cases.current_tenant() IS NOT NULL AND tenant_id = cases.current_tenant());
CREATE POLICY offering_public ON cases.offering FOR SELECT USING (true);
-- No policy on cases.outbox: the application role cannot read it (the relay gets its own grant in week 6).

-- The tenant administrator offers a case type (or stops offering it). Cases already open are not affected.
CREATE FUNCTION cases.set_offering(p_case_type text, p_institution jsonb, p_active boolean) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, cases AS $$
BEGIN
  IF NOT cases.current_is_tenant_admin() THEN RAISE EXCEPTION 'tenant administrator only' USING ERRCODE = '42501'; END IF;
  INSERT INTO cases.offering (tenant_id, case_type, institution, active, changed_by)
  VALUES (cases.current_tenant(), p_case_type, p_institution, p_active, cases.current_person())
  ON CONFLICT (tenant_id, case_type) DO UPDATE
    SET institution = EXCLUDED.institution, active = EXCLUDED.active, changed_by = EXCLUDED.changed_by, changed_at = now();
END $$;

-- A citizen opens a case with an institution that offers the case type. The API has validated the intake against
-- the case type's schema and passes the initial state and the queue whose turn it is.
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
  -- At most 20 open cases per applicant and institution: a bound on abuse, not a business rule.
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

-- One step of the workflow, as decided by the engine. Refused when the caller may not act on the case as this actor,
-- when the case moved on since the caller read it (version or state), or when a supervisor would confirm their own step.
CREATE FUNCTION cases.apply_transition(p_case uuid, p_expected_version integer, p_actor text, p_transition text,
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
  -- Not found and not visible look the same to the caller (no probing of other tenants' case ids).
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

-- Recomputes the hash chain of a case the caller can see; false when any event was altered (P6-SEC5).
CREATE FUNCTION cases.verify_chain(p_case uuid) RETURNS boolean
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

REVOKE ALL ON FUNCTION cases.set_offering(text, jsonb, boolean),
  cases.open_case(uuid, text, text, text, text, text, jsonb, text),
  cases.apply_transition(uuid, integer, text, text, text, text, text, boolean, text, text, text),
  cases.verify_chain(uuid), cases.event_hash(bytea, uuid, integer, timestamptz, text, uuid, text, text, text, text, text),
  cases.refuse_change() FROM PUBLIC;
GRANT USAGE ON SCHEMA cases TO civora_core_app;
GRANT SELECT ON cases.offering, cases.case, cases.case_event, cases.case_document, cases.task TO civora_core_app;
GRANT EXECUTE ON FUNCTION cases.current_person(), cases.current_tenant(), cases.current_is_tenant_admin(), cases.current_actors(),
  cases.set_offering(text, jsonb, boolean),
  cases.open_case(uuid, text, text, text, text, text, jsonb, text),
  cases.apply_transition(uuid, integer, text, text, text, text, text, boolean, text, text, text),
  cases.verify_chain(uuid), cases.event_hash(bytea, uuid, integer, timestamptz, text, uuid, text, text, text, text, text) TO civora_core_app;

-- Down Migration
DROP SCHEMA cases CASCADE;
