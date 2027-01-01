-- Up Migration
-- Phase 11 (finding S11-3; threats T-18, T-56; Phase 0 doc 10, purpose binding): what staff read of a citizen's request
-- is recorded before they get it, and shown to the citizen. One entry for each time the request, one of its documents
-- or the assistant's draft is given to a member of staff. The purpose is worked out here from the reader's place in the
-- case, never taken from the reader. No content of the request. Hash-chained per case like cases.case_event (P6-SEC5);
-- like it, not anchored outside the database (SR6-6).

CREATE TABLE cases.case_read (
  -- Checked by cases.record_read, not by a foreign key: its lock on the case would make every read wait for a step in
  -- progress (FOR UPDATE). Cases are never deleted.
  case_id      uuid NOT NULL,
  seq          integer NOT NULL CHECK (seq >= 1),
  at           timestamptz NOT NULL,
  reader_id    uuid NOT NULL,
  what         text NOT NULL CHECK (what IN ('request', 'document', 'draft')),
  document_id  uuid REFERENCES cases.case_document (id),
  purpose      text NOT NULL CHECK (purpose IN ('handling', 'supervision', 'queue', 'colleague')),
  prev_hash    bytea CHECK (length(prev_hash) = 32),
  hash         bytea NOT NULL CHECK (length(hash) = 32),
  PRIMARY KEY (case_id, seq),
  CHECK ((what = 'document') = (document_id IS NOT NULL)),
  CHECK ((seq = 1) = (prev_hash IS NULL))
);
COMMENT ON TABLE cases.case_read IS 'P11, S11-3. Append-only, hash-chained: each time staff were given a request, a document or a draft. purpose: handling (assigned to the reader), supervision (the reader supervises the office), queue (not assigned yet), colleague (assigned to somebody else).';
CREATE INDEX ON cases.case_read (reader_id, at);
-- No policy and no grant: written and read through the functions below only.
ALTER TABLE cases.case_read ENABLE ROW LEVEL SECURITY;

CREATE FUNCTION cases.refuse_read_change() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  RAISE EXCEPTION 'cases.case_read is append-only' USING ERRCODE = '55000';
END $$;
CREATE TRIGGER case_read_append_only BEFORE UPDATE OR DELETE ON cases.case_read FOR EACH ROW EXECUTE FUNCTION cases.refuse_read_change();
CREATE TRIGGER case_read_no_truncate BEFORE TRUNCATE ON cases.case_read FOR EACH STATEMENT EXECUTE FUNCTION cases.refuse_read_change();

CREATE FUNCTION cases.read_hash(p_prev bytea, p_case uuid, p_seq integer, p_at timestamptz, p_reader uuid, p_what text, p_document uuid, p_purpose text)
  RETURNS bytea LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, cases
  AS $$ SELECT sha256(coalesce(p_prev, '\x'::bytea)
         || convert_to(jsonb_build_array(p_case, p_seq, cases.utc_text(p_at), p_reader, p_what, p_document, p_purpose)::text, 'UTF8')) $$;

-- Records what the caller is about to be given. Same rule as the case_visible policy; anything else is "not found", so
-- the data cannot be given either (the service calls this first and stops when it fails).
CREATE FUNCTION cases.record_read(p_case uuid, p_what text, p_document uuid) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, cases AS $$
DECLARE
  v_person  uuid := cases.current_person();
  v_case    cases.case;
  v_last    cases.case_read;
  v_at      timestamptz;
  v_purpose text;
BEGIN
  SELECT * INTO v_case FROM cases.case c WHERE c.id = p_case;
  IF NOT FOUND OR v_person IS NULL OR cases.current_tenant() IS NULL OR v_case.tenant_id <> cases.current_tenant()
     OR v_case.office_id IS NULL OR NOT (v_case.office_id = ANY (cases.current_units())) THEN
    RAISE EXCEPTION 'case not found' USING ERRCODE = '42704';
  END IF;
  IF p_document IS NOT NULL AND NOT EXISTS (SELECT 1 FROM cases.case_document d WHERE d.id = p_document AND d.case_id = p_case) THEN
    RAISE EXCEPTION 'document not found' USING ERRCODE = '42704';
  END IF;
  v_purpose := CASE
    WHEN v_case.assignee = v_person THEN 'handling'
    WHEN 'supervisor' = ANY (cases.current_actors()) AND v_case.office_id = ANY (cases.current_supervised()) THEN 'supervision'
    WHEN v_case.assignee IS NULL THEN 'queue'
    ELSE 'colleague' END;
  -- One reader of this case at a time, for the chain. Not the row of the case: reading does not hold up a step.
  PERFORM pg_advisory_xact_lock(hashtextextended('cases.case_read:' || p_case::text, 0));
  SELECT * INTO v_last FROM cases.case_read r WHERE r.case_id = p_case ORDER BY r.seq DESC LIMIT 1;
  v_at := clock_timestamp();
  INSERT INTO cases.case_read (case_id, seq, at, reader_id, what, document_id, purpose, prev_hash, hash)
  VALUES (p_case, coalesce(v_last.seq, 0) + 1, v_at, v_person, p_what, p_document, v_purpose, v_last.hash,
          cases.read_hash(v_last.hash, p_case, coalesce(v_last.seq, 0) + 1, v_at, v_person, p_what, p_document, v_purpose));
END $$;

-- Who may see the record: the applicant ('applicant') and the supervisors of the case's office ('supervisor').
CREATE FUNCTION cases.reads_viewer(p_case uuid) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, cases AS $$
  SELECT CASE
    WHEN cases.current_tenant() IS NULL AND c.applicant_id = cases.current_person() THEN 'applicant'
    WHEN c.tenant_id = cases.current_tenant() AND c.office_id = ANY (cases.current_units()) AND c.office_id = ANY (cases.current_supervised())
         AND 'supervisor' = ANY (cases.current_actors()) THEN 'supervisor' END
    FROM cases.case c WHERE c.id = p_case $$;

-- The newest entries. Readers are numbered in the order they first read, so the applicant sees how many people it was;
-- who they are only the supervisor sees (as in the case itself, where the applicant never sees the officer). A document
-- read by the assistant is in the case's history already (cases.agent_act) and is shown here with them.
CREATE FUNCTION cases.reads_of(p_case uuid, p_limit integer)
  RETURNS TABLE (at timestamptz, reader integer, reader_id uuid, what text, document_code text, purpose text)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, cases AS $$
#variable_conflict use_column
DECLARE
  v_viewer text := cases.reads_viewer(p_case);
BEGIN
  IF v_viewer IS NULL THEN RAISE EXCEPTION 'case not found' USING ERRCODE = '42704'; END IF;
  RETURN QUERY
    WITH people AS (
      SELECT r.reader_id AS id, row_number() OVER (ORDER BY min(r.seq))::integer AS n FROM cases.case_read r WHERE r.case_id = p_case GROUP BY r.reader_id),
    entries AS (
      SELECT r.at, p.n, r.reader_id AS id, r.what, r.document_id AS doc, r.purpose FROM cases.case_read r JOIN people p ON p.id = r.reader_id WHERE r.case_id = p_case
      UNION ALL
      SELECT e.at, NULL, NULL, 'document', (e.data ->> 'documentId')::uuid, 'assistant' FROM cases.case_event e
       WHERE e.case_id = p_case AND e.transition = 'draft-document-read')
    SELECT x.at, x.n, CASE WHEN v_viewer = 'supervisor' THEN x.id END, x.what, d.document_code, x.purpose
      FROM entries x LEFT JOIN cases.case_document d ON d.id = x.doc ORDER BY x.at DESC, x.n LIMIT least(greatest(p_limit, 1), 2000);
END $$;

-- False when any entry was altered or taken out of the middle. Like cases.verify_chain it cannot see entries missing at the end.
CREATE FUNCTION cases.verify_reads(p_case uuid) RETURNS boolean
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, cases AS $$
DECLARE
  v_prev bytea := NULL;
  v_n    integer := 0;
  r      cases.case_read;
BEGIN
  IF cases.reads_viewer(p_case) IS NULL THEN RAISE EXCEPTION 'case not found' USING ERRCODE = '42704'; END IF;
  FOR r IN SELECT * FROM cases.case_read x WHERE x.case_id = p_case ORDER BY x.seq LOOP
    v_n := v_n + 1;
    IF r.seq <> v_n OR r.prev_hash IS DISTINCT FROM v_prev
       OR r.hash <> cases.read_hash(v_prev, r.case_id, r.seq, r.at, r.reader_id, r.what, r.document_id, r.purpose) THEN
      RETURN false;
    END IF;
    v_prev := r.hash;
  END LOOP;
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION cases.refuse_read_change(), cases.read_hash(bytea, uuid, integer, timestamptz, uuid, text, uuid, text),
  cases.record_read(uuid, text, uuid), cases.reads_viewer(uuid), cases.reads_of(uuid, integer), cases.verify_reads(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cases.record_read(uuid, text, uuid), cases.reads_of(uuid, integer), cases.verify_reads(uuid) TO civora_core_app;

-- Down Migration
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM cases.case_read) THEN
    RAISE EXCEPTION 'cases.case_read is not empty: export it before removing it' USING ERRCODE = '55000';
  END IF;
END $$;
DROP FUNCTION cases.verify_reads(uuid);
DROP FUNCTION cases.reads_of(uuid, integer);
DROP FUNCTION cases.reads_viewer(uuid);
DROP FUNCTION cases.record_read(uuid, text, uuid);
DROP FUNCTION cases.read_hash(bytea, uuid, integer, timestamptz, uuid, text, uuid, text);
DROP TABLE cases.case_read;
DROP FUNCTION cases.refuse_read_change();
