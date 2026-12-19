-- Up Migration
-- Phase 9 week 6: diplomas issued in bulk by an education issuer (P9-API2, P9-F4, P9-D3, P9-AC1; docs/phase-9/09).
--
-- 1. A diploma officer of the university sends a batch (wallet.prepare_diploma_batch): idempotent per issuer and key;
--    every row was checked by the core before (diplomaProblems, PV-23); here the institution, the row count (PV-22) and
--    duplicate diploma numbers are checked again. Nothing is signed yet.
-- 2. Another member of the university's staff approves it (PV-21; Cedar FED1, and constraint diploma_batch_second_person
--    here): every diploma gets a status-list entry (wallet.approve_diploma_batch); the core signs each one in the HSM
--    with the university's key and stores it with the digest of a collection code (wallet.store_signed_diplomas). A
--    rejected batch's rows are deleted: no claim is kept for a diploma that was never issued.
-- 3. The graduate, signed in, enters the collection code the university gave them (wallet.collect_diploma); the
--    diploma is then theirs and listed for them. Failed codes are counted per person (PV-27). Lost codes are replaced
--    by the university's staff for diplomas not yet collected (PV-26).
-- 4. The university's staff revoke or suspend a diploma (wallet.set_diploma_status): its status-list bits change.
--
-- A diploma is signed without a holder key (no cnf, PV-25): it is signed at approval, before the graduate has a wallet.
-- Synthetic data only: the issuer is SIMULATED (issuer_profile constraints, week 5). The application role reaches these
-- tables only through the functions below (row security on, no policy, no grant).

CREATE TABLE wallet.diploma_batch (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  issuer_id        uuid NOT NULL REFERENCES wallet.issuer(id),
  -- ADR-015: the sender's key for this batch; the same key with the same rows is the same batch.
  idempotency_key  text NOT NULL CHECK (idempotency_key ~ '^[A-Za-z0-9_-]{16,64}$'),
  content_digest   bytea NOT NULL CHECK (length(content_digest) = 32),
  row_count        integer NOT NULL CHECK (row_count BETWEEN 1 AND 2000),
  prepared_by      uuid NOT NULL,
  prepared_at      timestamptz NOT NULL DEFAULT now(),
  status           text NOT NULL DEFAULT 'prepared' CHECK (status IN ('prepared', 'approved', 'issued', 'rejected')),
  decided_by       uuid,
  decided_at       timestamptz,
  issued_at        timestamptz,
  reject_reason    text CHECK (reject_reason IN ('errors-in-rows', 'not-ours', 'sent-twice', 'other')),
  UNIQUE (issuer_id, idempotency_key),
  -- PV-21 (FED1 in Cedar): the person who prepared a batch never approves or rejects it.
  CONSTRAINT diploma_batch_second_person CHECK (decided_by IS NULL OR decided_by <> prepared_by),
  CHECK ((status = 'prepared') = (decided_by IS NULL)),
  CHECK ((status = 'prepared') = (decided_at IS NULL)),
  CHECK ((status = 'rejected') = (reject_reason IS NOT NULL)),
  CHECK ((status = 'issued') = (issued_at IS NOT NULL))
);
COMMENT ON TABLE wallet.diploma_batch IS 'P9-API2, P9-F4. Diploma batches of an education issuer: prepared, approved by a second person, issued or rejected.';
CREATE INDEX ON wallet.diploma_batch (issuer_id, prepared_at DESC);

CREATE TABLE wallet.diploma (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id           uuid NOT NULL REFERENCES wallet.diploma_batch(id),
  issuer_id          uuid NOT NULL REFERENCES wallet.issuer(id),
  credential_type_id uuid NOT NULL REFERENCES wallet.credential_type(id),
  row_no             integer NOT NULL CHECK (row_no BETWEEN 1 AND 2000),
  diploma_number     text NOT NULL CHECK (diploma_number ~ '^[A-Z0-9][A-Z0-9/-]{3,39}$'),
  -- The row's claims as sent (PV-23): personal data of a synthetic graduate, kept to sign and to show the holder (Q9-6).
  claims             jsonb NOT NULL CHECK (jsonb_typeof(claims) = 'object'),
  status_list_id     bigint REFERENCES wallet.status_list(id),
  status_idx         integer CHECK (status_idx >= 0),
  expires_at         timestamptz,
  -- The SD-JWT VC signed in the HSM with the university's key, with all its disclosures (no cnf, PV-25).
  credential         text CHECK (credential ~ '^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+~'),
  collection_digest  bytea UNIQUE CHECK (length(collection_digest) = 32),
  status             text NOT NULL DEFAULT 'prepared' CHECK (status IN ('prepared', 'signing', 'valid', 'suspended', 'revoked')),
  status_reason      text CHECK (status_reason IN ('issued-in-error', 'data-changed', 'fraud', 'under-review', 'review-cleared')),
  status_changed_at  timestamptz,
  issued_at          timestamptz,
  holder_person_id   uuid,
  collected_at       timestamptz,
  UNIQUE (batch_id, row_no),
  UNIQUE (status_list_id, status_idx),
  CHECK ((status = 'prepared') = (status_list_id IS NULL)),
  CHECK ((status_list_id IS NULL) = (status_idx IS NULL)),
  CHECK ((status_list_id IS NULL) = (expires_at IS NULL)),
  CHECK ((status IN ('prepared', 'signing')) = (credential IS NULL)),
  CHECK ((credential IS NULL) = (collection_digest IS NULL)),
  CHECK ((credential IS NULL) = (issued_at IS NULL)),
  CHECK ((holder_person_id IS NULL) = (collected_at IS NULL)),
  CHECK (holder_person_id IS NULL OR credential IS NOT NULL),
  CHECK ((status IN ('prepared', 'signing') AND status_reason IS NULL)
      OR (status = 'valid' AND (status_reason IS NULL OR status_reason = 'review-cleared'))
      OR (status IN ('suspended', 'revoked') AND status_reason IS NOT NULL))
);
COMMENT ON TABLE wallet.diploma IS 'P9-F4. Diplomas of a batch: claims, status entry, the signed SD-JWT VC (no holder key), collection code digest, holder once collected.';
-- One diploma number per university (a rejected batch's rows are deleted, so its numbers can be sent again).
CREATE UNIQUE INDEX diploma_number_per_issuer ON wallet.diploma (issuer_id, diploma_number);
CREATE INDEX ON wallet.diploma (holder_person_id) WHERE holder_person_id IS NOT NULL;

CREATE TABLE wallet.diploma_event (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  batch_id    uuid NOT NULL,
  diploma_id  uuid,
  action      text NOT NULL CHECK (action IN ('prepared', 'approved', 'rejected', 'issued', 'suspended', 'reinstated', 'revoked', 'new-collection-code', 'collected')),
  reason      text,
  actor       text NOT NULL CHECK (actor ~ '^(staff|person):[0-9a-f-]{36}$'),
  at          timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE wallet.diploma_event IS 'P9-F4. What happened to a batch and its diplomas, and who did it (append-only). The rows of a rejected batch leave only its events.';
CREATE INDEX ON wallet.diploma_event (batch_id, at);
CREATE INDEX ON wallet.diploma_event (diploma_id, at) WHERE diploma_id IS NOT NULL;

-- PV-27: failed collection codes, per person, to slow guessing (10 in 24 hours). Kept 24 hours.
CREATE TABLE wallet.diploma_collection_failure (
  person_id  uuid NOT NULL,
  at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON wallet.diploma_collection_failure (person_id, at);

ALTER TABLE wallet.diploma_batch ENABLE ROW LEVEL SECURITY;
ALTER TABLE wallet.diploma ENABLE ROW LEVEL SECURITY;
ALTER TABLE wallet.diploma_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE wallet.diploma_collection_failure ENABLE ROW LEVEL SECURITY;

-- The issuer of a slug when it is an education issuer of this institution; else 42501 (not this staff's issuer).
CREATE FUNCTION wallet.education_issuer_of(p_slug text, p_tenant uuid) RETURNS uuid
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, wallet AS $$
DECLARE r uuid;
BEGIN
  SELECT i.id INTO r FROM wallet.issuer i JOIN wallet.issuer_profile p ON p.issuer_id = i.id
   WHERE i.slug = p_slug AND i.kind = 'education' AND i.status = 'active' AND p.tenant_id = p_tenant;
  IF r IS NULL THEN RAISE EXCEPTION 'not an education issuer of this institution' USING ERRCODE = '42501'; END IF;
  RETURN r;
END $$;

-- 1. Prepare. Outcomes: created, same (this key with these rows: the batch already sent), conflict (this key with other
-- rows), duplicate (diploma numbers twice in the rows, or already issued by this university: listed in duplicates).
CREATE FUNCTION wallet.prepare_diploma_batch(p_slug text, p_tenant uuid, p_actor uuid, p_key text, p_digest bytea, p_rows jsonb,
                                             OUT batch_id uuid, OUT outcome text, OUT duplicates text[])
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, wallet AS $$
DECLARE
  iss uuid := wallet.education_issuer_of(p_slug, p_tenant);
  b wallet.diploma_batch%ROWTYPE;
  t uuid;
  n integer;
  cap integer;
BEGIN
  IF p_actor IS NULL THEN RAISE EXCEPTION 'the member of staff is required' USING ERRCODE = '42501'; END IF;
  IF jsonb_typeof(p_rows) <> 'array' THEN RAISE EXCEPTION 'rows must be an array' USING ERRCODE = '22023'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('wallet.diploma_batch:' || iss::text, 0));
  SELECT * INTO b FROM wallet.diploma_batch db WHERE db.issuer_id = iss AND db.idempotency_key = p_key;
  IF FOUND THEN
    batch_id := b.id;
    outcome := CASE WHEN b.content_digest = p_digest THEN 'same' ELSE 'conflict' END;
    RETURN;
  END IF;
  n := jsonb_array_length(p_rows);
  SELECT p.max_batch_rows INTO cap FROM wallet.issuer_profile p WHERE p.issuer_id = iss;
  IF n < 1 OR n > cap THEN RAISE EXCEPTION 'a batch holds 1 to % rows', cap USING ERRCODE = '22023'; END IF;
  IF EXISTS (SELECT FROM jsonb_array_elements(p_rows) r WHERE jsonb_typeof(r) <> 'object' OR jsonb_typeof(r->'diploma_number') <> 'string') THEN
    RAISE EXCEPTION 'every row is an object with a diploma_number' USING ERRCODE = '22023';
  END IF;
  SELECT array_agg(DISTINCT x.num ORDER BY x.num) INTO duplicates FROM (
    SELECT r->>'diploma_number' AS num FROM jsonb_array_elements(p_rows) r GROUP BY 1 HAVING count(*) > 1
    UNION
    SELECT d.diploma_number FROM wallet.diploma d WHERE d.issuer_id = iss
       AND d.diploma_number IN (SELECT r->>'diploma_number' FROM jsonb_array_elements(p_rows) r)) x;
  IF duplicates IS NOT NULL THEN outcome := 'duplicate'; RETURN; END IF;
  SELECT ct.id INTO t FROM wallet.credential_type ct WHERE ct.issuer_id = iss AND ct.claim_source = 'issuer-batch';
  IF t IS NULL THEN RAISE EXCEPTION 'this issuer has no diploma type' USING ERRCODE = '55000'; END IF;
  INSERT INTO wallet.diploma_batch (issuer_id, idempotency_key, content_digest, row_count, prepared_by)
  VALUES (iss, p_key, p_digest, n, p_actor) RETURNING id INTO batch_id;
  INSERT INTO wallet.diploma (batch_id, issuer_id, credential_type_id, row_no, diploma_number, claims)
  SELECT batch_id, iss, t, x.ord, x.r->>'diploma_number', x.r FROM jsonb_array_elements(p_rows) WITH ORDINALITY AS x(r, ord);
  INSERT INTO wallet.diploma_event (batch_id, action, actor) VALUES (batch_id, 'prepared', 'staff:' || p_actor::text);
  outcome := 'created';
END $$;

-- A free status index of this issuer's open list (random, as record_issuance; free in both issuance tables).
CREATE FUNCTION wallet.next_diploma_status(p_issuer uuid, p_bits smallint, OUT list_id bigint, OUT idx integer)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, wallet AS $$
DECLARE l wallet.status_list%ROWTYPE; u bytea; candidate integer; tries integer := 0;
BEGIN
  SELECT * INTO l FROM wallet.status_list sl WHERE sl.issuer_id = p_issuer AND sl.bits = p_bits AND sl.full_since IS NULL
   ORDER BY sl.id LIMIT 1 FOR UPDATE;
  IF NOT FOUND THEN
    INSERT INTO wallet.status_list (issuer_id, bits, size, bitmap)
    VALUES (p_issuer, p_bits, 131072, decode(repeat('00', 131072 * p_bits / 8), 'hex')) RETURNING * INTO l;
  END IF;
  LOOP
    tries := tries + 1;
    u := uuid_send(gen_random_uuid());
    candidate := (((get_byte(u, 0) & 127) << 24) | (get_byte(u, 1) << 16) | (get_byte(u, 2) << 8) | get_byte(u, 3)) % l.size;
    EXIT WHEN NOT EXISTS (SELECT FROM wallet.diploma d WHERE d.status_list_id = l.id AND d.status_idx = candidate)
          AND NOT EXISTS (SELECT FROM wallet.issued_credential ic WHERE ic.status_list_id = l.id AND ic.status_idx = candidate);
    IF tries > 64 THEN RAISE EXCEPTION 'no free status index' USING ERRCODE = '53000'; END IF;
  END LOOP;
  UPDATE wallet.status_list sl SET allocated = sl.allocated + 1,
         full_since = CASE WHEN sl.allocated + 1 >= sl.size * 9 / 10 THEN now() END
   WHERE sl.id = l.id;
  list_id := l.id;
  idx := candidate;
END $$;

-- 2. Approve: by a second person (P0002 unknown batch, 42501 own batch or another institution's, 55000 not open).
-- A prepared batch becomes approved and every diploma gets its status entry and expiry; an approved batch whose
-- signing stopped part way is resumed. Returns the diplomas still to sign.
CREATE FUNCTION wallet.approve_diploma_batch(p_batch uuid, p_tenant uuid, p_actor uuid)
  RETURNS TABLE (diploma_id uuid, row_no integer, diploma_number text, claims jsonb, status_list_id bigint, status_idx integer, expires_at timestamptz)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, wallet AS $$
DECLARE b wallet.diploma_batch%ROWTYPE; t wallet.credential_type%ROWTYPE; d record; s record;
BEGIN
  IF p_actor IS NULL THEN RAISE EXCEPTION 'the member of staff is required' USING ERRCODE = '42501'; END IF;
  SELECT * INTO b FROM wallet.diploma_batch db WHERE db.id = p_batch FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS (SELECT FROM wallet.issuer_profile p WHERE p.issuer_id = b.issuer_id AND p.tenant_id = p_tenant) THEN
    RAISE EXCEPTION 'unknown batch' USING ERRCODE = 'P0002';
  END IF;
  IF b.prepared_by = p_actor THEN RAISE EXCEPTION 'a second member of staff approves a batch' USING ERRCODE = '42501'; END IF;
  IF b.status NOT IN ('prepared', 'approved') THEN RAISE EXCEPTION 'this batch is %', b.status USING ERRCODE = '55000'; END IF;
  IF b.status = 'prepared' THEN
    SELECT ct.* INTO t FROM wallet.credential_type ct JOIN wallet.diploma dd ON dd.credential_type_id = ct.id WHERE dd.batch_id = b.id LIMIT 1;
    FOR d IN SELECT dd.id FROM wallet.diploma dd WHERE dd.batch_id = b.id ORDER BY dd.row_no LOOP
      SELECT * INTO s FROM wallet.next_diploma_status(b.issuer_id, t.status_bits);
      UPDATE wallet.diploma dd SET status = 'signing', status_list_id = s.list_id, status_idx = s.idx,
             expires_at = now() + make_interval(days => t.validity_days)
       WHERE dd.id = d.id;
    END LOOP;
    UPDATE wallet.diploma_batch db SET status = 'approved', decided_by = p_actor, decided_at = now() WHERE db.id = b.id;
    INSERT INTO wallet.diploma_event (batch_id, action, actor) VALUES (b.id, 'approved', 'staff:' || p_actor::text);
  END IF;
  RETURN QUERY SELECT dd.id, dd.row_no, dd.diploma_number, dd.claims, dd.status_list_id, dd.status_idx, dd.expires_at
                 FROM wallet.diploma dd WHERE dd.batch_id = b.id AND dd.status = 'signing' ORDER BY dd.row_no;
END $$;

-- Stores signed diplomas: items [{id, credential, collection_digest (hex)}] of this batch, still to sign. When none is
-- left the batch is issued. Returns how many were stored.
CREATE FUNCTION wallet.store_signed_diplomas(p_batch uuid, p_actor uuid, p_items jsonb) RETURNS integer
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, wallet AS $$
DECLARE n integer;
BEGIN
  IF NOT EXISTS (SELECT FROM wallet.diploma_batch db WHERE db.id = p_batch AND db.status = 'approved' AND db.decided_by IS NOT NULL) THEN
    RAISE EXCEPTION 'this batch is not being issued' USING ERRCODE = '55000';
  END IF;
  WITH items AS (
    SELECT (x->>'id')::uuid AS id, x->>'credential' AS credential, decode(x->>'collection_digest', 'hex') AS digest
      FROM jsonb_array_elements(p_items) x
  ), done AS (
    UPDATE wallet.diploma dd SET credential = i.credential, collection_digest = i.digest, status = 'valid', issued_at = now()
      FROM items i WHERE dd.id = i.id AND dd.batch_id = p_batch AND dd.status = 'signing'
    RETURNING dd.id
  ), ev AS (
    INSERT INTO wallet.diploma_event (batch_id, diploma_id, action, actor) SELECT p_batch, done.id, 'issued', 'staff:' || p_actor::text FROM done
  )
  SELECT count(*) INTO n FROM done;
  IF NOT EXISTS (SELECT FROM wallet.diploma dd WHERE dd.batch_id = p_batch AND dd.status = 'signing') THEN
    UPDATE wallet.diploma_batch db SET status = 'issued', issued_at = now() WHERE db.id = p_batch AND db.status = 'approved';
  END IF;
  RETURN n;
END $$;

-- Reject a prepared batch (a second person, as approval); its rows are deleted. Outcomes as approve's errors.
CREATE FUNCTION wallet.reject_diploma_batch(p_batch uuid, p_tenant uuid, p_actor uuid, p_reason text) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, wallet AS $$
DECLARE b wallet.diploma_batch%ROWTYPE;
BEGIN
  IF p_actor IS NULL THEN RAISE EXCEPTION 'the member of staff is required' USING ERRCODE = '42501'; END IF;
  SELECT * INTO b FROM wallet.diploma_batch db WHERE db.id = p_batch FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS (SELECT FROM wallet.issuer_profile p WHERE p.issuer_id = b.issuer_id AND p.tenant_id = p_tenant) THEN
    RAISE EXCEPTION 'unknown batch' USING ERRCODE = 'P0002';
  END IF;
  IF b.prepared_by = p_actor THEN RAISE EXCEPTION 'a second member of staff decides on a batch' USING ERRCODE = '42501'; END IF;
  IF b.status <> 'prepared' THEN RAISE EXCEPTION 'this batch is %', b.status USING ERRCODE = '55000'; END IF;
  DELETE FROM wallet.diploma dd WHERE dd.batch_id = b.id;
  UPDATE wallet.diploma_batch db SET status = 'rejected', decided_by = p_actor, decided_at = now(), reject_reason = p_reason WHERE db.id = b.id;
  INSERT INTO wallet.diploma_event (batch_id, action, reason, actor) VALUES (b.id, 'rejected', p_reason, 'staff:' || p_actor::text);
END $$;

-- 4. Suspend, reinstate or revoke a diploma (the university's staff). Revocation is final. Returns the list's version.
CREATE FUNCTION wallet.set_diploma_status(p_diploma uuid, p_tenant uuid, p_status text, p_reason text, p_actor uuid) RETURNS bigint
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, wallet AS $$
DECLARE d wallet.diploma%ROWTYPE; l wallet.status_list%ROWTYPE; val integer;
BEGIN
  IF p_actor IS NULL THEN RAISE EXCEPTION 'the member of staff is required' USING ERRCODE = '42501'; END IF;
  IF NOT ((p_status = 'suspended' AND p_reason IN ('under-review'))
       OR (p_status = 'valid' AND p_reason = 'review-cleared')
       OR (p_status = 'revoked' AND p_reason IN ('issued-in-error', 'data-changed', 'fraud'))) THEN
    RAISE EXCEPTION 'this reason does not fit this action' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO d FROM wallet.diploma dd WHERE dd.id = p_diploma FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS (SELECT FROM wallet.issuer_profile p WHERE p.issuer_id = d.issuer_id AND p.tenant_id = p_tenant) THEN
    RAISE EXCEPTION 'unknown diploma' USING ERRCODE = '23503';
  END IF;
  IF d.status IN ('prepared', 'signing') THEN RAISE EXCEPTION 'this diploma is not issued' USING ERRCODE = '55000'; END IF;
  IF d.status = 'revoked' THEN RAISE EXCEPTION 'a revoked diploma stays revoked' USING ERRCODE = '55000'; END IF;
  IF d.status = p_status THEN RAISE EXCEPTION 'no change' USING ERRCODE = '55000'; END IF;
  val := CASE p_status WHEN 'valid' THEN 0 WHEN 'revoked' THEN 1 WHEN 'suspended' THEN 2 END;
  SELECT * INTO l FROM wallet.status_list sl WHERE sl.id = d.status_list_id FOR UPDATE;
  UPDATE wallet.diploma dd SET status = p_status, status_reason = p_reason, status_changed_at = now() WHERE dd.id = d.id;
  UPDATE wallet.status_list sl SET bitmap = wallet.bitmap_set(sl.bitmap, sl.bits, d.status_idx, val), version = sl.version + 1, updated_at = now()
   WHERE sl.id = l.id;
  INSERT INTO wallet.diploma_event (batch_id, diploma_id, action, reason, actor)
  VALUES (d.batch_id, d.id, CASE p_status WHEN 'valid' THEN 'reinstated' WHEN 'revoked' THEN 'revoked' ELSE 'suspended' END, p_reason, 'staff:' || p_actor::text);
  RETURN l.version + 1;
END $$;

-- New collection codes (PV-26): for issued diplomas of this institution not yet collected, when the codes were lost.
-- items [{id, collection_digest (hex)}]; one row per item: done, unknown (not issued, or another institution's) or
-- collected (the graduate has it: the old code is spent, nothing to replace).
CREATE FUNCTION wallet.new_collection_codes(p_tenant uuid, p_actor uuid, p_items jsonb)
  RETURNS TABLE (diploma_id uuid, outcome text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, wallet AS $$
DECLARE x jsonb; d wallet.diploma%ROWTYPE;
BEGIN
  IF p_actor IS NULL THEN RAISE EXCEPTION 'the member of staff is required' USING ERRCODE = '42501'; END IF;
  IF jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) > 2000 THEN RAISE EXCEPTION 'at most 2000 items' USING ERRCODE = '22023'; END IF;
  FOR x IN SELECT * FROM jsonb_array_elements(p_items) LOOP
    diploma_id := (x->>'id')::uuid;
    SELECT * INTO d FROM wallet.diploma dd WHERE dd.id = diploma_id FOR UPDATE;
    IF NOT FOUND OR d.credential IS NULL OR NOT EXISTS (SELECT FROM wallet.issuer_profile p WHERE p.issuer_id = d.issuer_id AND p.tenant_id = p_tenant) THEN
      outcome := 'unknown';
    ELSIF d.holder_person_id IS NOT NULL THEN
      outcome := 'collected';
    ELSE
      UPDATE wallet.diploma dd SET collection_digest = decode(x->>'collection_digest', 'hex') WHERE dd.id = d.id;
      INSERT INTO wallet.diploma_event (batch_id, diploma_id, action, actor) VALUES (d.batch_id, d.id, 'new-collection-code', 'staff:' || p_actor::text);
      outcome := 'done';
    END IF;
    RETURN NEXT;
  END LOOP;
END $$;

-- 3. Collect: the signed-in person enters a code. Outcomes: collected, already-yours, unknown (no such code, or a code
-- already used by someone else: the same answer, and counted), locked (10 failures in 24 hours, PV-27).
CREATE FUNCTION wallet.collect_diploma(p_person uuid, p_digest bytea, OUT outcome text, OUT diploma_id uuid)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, wallet AS $$
DECLARE d wallet.diploma%ROWTYPE;
BEGIN
  IF p_person IS NULL THEN RAISE EXCEPTION 'the person is required' USING ERRCODE = '42501'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('wallet.diploma_collect:' || p_person::text, 0));
  DELETE FROM wallet.diploma_collection_failure f WHERE f.at < now() - interval '24 hours';
  IF (SELECT count(*) FROM wallet.diploma_collection_failure f WHERE f.person_id = p_person) >= 10 THEN outcome := 'locked'; RETURN; END IF;
  SELECT * INTO d FROM wallet.diploma dd WHERE dd.collection_digest = p_digest AND dd.credential IS NOT NULL FOR UPDATE;
  IF NOT FOUND OR (d.holder_person_id IS NOT NULL AND d.holder_person_id <> p_person) THEN
    INSERT INTO wallet.diploma_collection_failure (person_id) VALUES (p_person);
    outcome := 'unknown';
    RETURN;
  END IF;
  diploma_id := d.id;
  IF d.holder_person_id = p_person THEN outcome := 'already-yours'; RETURN; END IF;
  UPDATE wallet.diploma dd SET holder_person_id = p_person, collected_at = now() WHERE dd.id = d.id;
  INSERT INTO wallet.diploma_event (batch_id, diploma_id, action, actor) VALUES (d.batch_id, d.id, 'collected', 'person:' || p_person::text);
  outcome := 'collected';
END $$;

-- The holder's diplomas (their claims, issuer, status, the signed credential).
CREATE FUNCTION wallet.diplomas_of(p_person uuid)
  RETURNS TABLE (id uuid, issuer_slug text, issuer_display jsonb, simulated boolean, vct text, claims jsonb, status text, status_reason text,
                 issued_at timestamptz, expires_at timestamptz, collected_at timestamptz, credential text, status_list_id bigint, status_idx integer)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, wallet AS $$
  SELECT d.id, i.slug, i.display, p.simulated, ct.vct, d.claims, d.status, d.status_reason, d.issued_at, d.expires_at, d.collected_at, d.credential,
         d.status_list_id, d.status_idx
    FROM wallet.diploma d JOIN wallet.issuer i ON i.id = d.issuer_id JOIN wallet.issuer_profile p ON p.issuer_id = i.id
    JOIN wallet.credential_type ct ON ct.id = d.credential_type_id
   WHERE d.holder_person_id = p_person
   ORDER BY d.issued_at DESC
$$;

-- The university's staff: their issuer's batches, newest first.
CREATE FUNCTION wallet.diploma_batches(p_slug text, p_tenant uuid, p_limit integer)
  RETURNS TABLE (id uuid, status text, row_count integer, prepared_by uuid, prepared_at timestamptz, decided_by uuid, decided_at timestamptz,
                 issued_at timestamptz, reject_reason text, issued integer, collected integer, revoked integer)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, wallet AS $$
  SELECT b.id, b.status, b.row_count, b.prepared_by, b.prepared_at, b.decided_by, b.decided_at, b.issued_at, b.reject_reason,
         (SELECT count(*) FROM wallet.diploma d WHERE d.batch_id = b.id AND d.credential IS NOT NULL)::integer,
         (SELECT count(*) FROM wallet.diploma d WHERE d.batch_id = b.id AND d.holder_person_id IS NOT NULL)::integer,
         (SELECT count(*) FROM wallet.diploma d WHERE d.batch_id = b.id AND d.status = 'revoked')::integer
    FROM wallet.diploma_batch b
   WHERE b.issuer_id = wallet.education_issuer_of(p_slug, p_tenant)
   ORDER BY b.prepared_at DESC
   LIMIT least(greatest(p_limit, 1), 200)
$$;

-- One batch with its rows (claims for the university's own staff), for this institution only.
CREATE FUNCTION wallet.diploma_batch_rows(p_batch uuid, p_tenant uuid)
  RETURNS TABLE (id uuid, row_no integer, diploma_number text, claims jsonb, status text, status_reason text, issued_at timestamptz,
                 expires_at timestamptz, collected boolean)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, wallet AS $$
  SELECT d.id, d.row_no, d.diploma_number, d.claims, d.status, d.status_reason, d.issued_at, d.expires_at, d.holder_person_id IS NOT NULL
    FROM wallet.diploma d JOIN wallet.diploma_batch b ON b.id = d.batch_id JOIN wallet.issuer_profile p ON p.issuer_id = b.issuer_id
   WHERE d.batch_id = p_batch AND p.tenant_id = p_tenant
   ORDER BY d.row_no
$$;

CREATE FUNCTION wallet.diploma_batch_one(p_batch uuid, p_tenant uuid)
  RETURNS TABLE (id uuid, issuer_slug text, status text, row_count integer, prepared_by uuid, prepared_at timestamptz, decided_by uuid,
                 decided_at timestamptz, issued_at timestamptz, reject_reason text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, wallet AS $$
  SELECT b.id, i.slug, b.status, b.row_count, b.prepared_by, b.prepared_at, b.decided_by, b.decided_at, b.issued_at, b.reject_reason
    FROM wallet.diploma_batch b JOIN wallet.issuer i ON i.id = b.issuer_id JOIN wallet.issuer_profile p ON p.issuer_id = b.issuer_id
   WHERE b.id = p_batch AND p.tenant_id = p_tenant
$$;

-- A diploma's batch (for the second-person rule on a new collection code), within the institution.
CREATE FUNCTION wallet.diploma_batch_of(p_diploma uuid, p_tenant uuid, OUT batch_id uuid, OUT prepared_by uuid, OUT issuer_slug text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, wallet AS $$
  SELECT b.id, b.prepared_by, i.slug FROM wallet.diploma d JOIN wallet.diploma_batch b ON b.id = d.batch_id JOIN wallet.issuer i ON i.id = b.issuer_id
    JOIN wallet.issuer_profile p ON p.issuer_id = b.issuer_id
   WHERE d.id = p_diploma AND p.tenant_id = p_tenant
$$;

-- Diplomas are issued only from a batch: Phase 4's issuance refuses a type whose claims come from the issuer's batch.
CREATE OR REPLACE FUNCTION wallet.record_issuance(p_type uuid, p_subject uuid, p_holder_jkt text, p_expires_at timestamptz, p_actor text,
                                       OUT issued_credential_id uuid, OUT status_list_id bigint, OUT status_idx integer)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, wallet AS $$
DECLARE
  t wallet.credential_type%ROWTYPE;
  l wallet.status_list%ROWTYPE;
  u bytea;
  candidate integer;
  tries integer := 0;
BEGIN
  SELECT * INTO t FROM wallet.credential_type ct WHERE ct.id = p_type;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown credential type' USING ERRCODE = '23503'; END IF;
  IF t.claim_source = 'issuer-batch' THEN RAISE EXCEPTION 'this type is issued only from its issuer''s batch' USING ERRCODE = '22023'; END IF;
  IF (SELECT i.status FROM wallet.issuer i WHERE i.id = t.issuer_id) <> 'active' THEN
    RAISE EXCEPTION 'issuer not active' USING ERRCODE = '55000';
  END IF;
  IF p_expires_at <= now() OR p_expires_at > now() + make_interval(days => t.validity_days) + interval '1 day' THEN
    RAISE EXCEPTION 'expiry outside the type''s validity' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO l FROM wallet.status_list sl
   WHERE sl.issuer_id = t.issuer_id AND sl.bits = t.status_bits AND sl.full_since IS NULL
   ORDER BY sl.id LIMIT 1 FOR UPDATE;
  IF NOT FOUND THEN
    INSERT INTO wallet.status_list (issuer_id, bits, size, bitmap)
    VALUES (t.issuer_id, t.status_bits, 131072, decode(repeat('00', 131072 * t.status_bits / 8), 'hex'))
    RETURNING * INTO l;
  END IF;
  LOOP
    tries := tries + 1;
    u := uuid_send(gen_random_uuid());     -- bytes 0-3 of a version 4 UUID are random (strong source)
    candidate := (((get_byte(u, 0) & 127) << 24) | (get_byte(u, 1) << 16) | (get_byte(u, 2) << 8) | get_byte(u, 3)) % l.size;
    EXIT WHEN NOT EXISTS (SELECT FROM wallet.issued_credential ic WHERE ic.status_list_id = l.id AND ic.status_idx = candidate)
          AND NOT EXISTS (SELECT FROM wallet.diploma d WHERE d.status_list_id = l.id AND d.status_idx = candidate);
    IF tries > 64 THEN RAISE EXCEPTION 'no free status index' USING ERRCODE = '53000'; END IF;
  END LOOP;
  INSERT INTO wallet.issued_credential (issuer_id, credential_type_id, subject_person_id, holder_jkt, status_list_id, status_idx, expires_at)
  VALUES (t.issuer_id, t.id, p_subject, p_holder_jkt, l.id, candidate, p_expires_at)
  RETURNING id INTO issued_credential_id;
  INSERT INTO wallet.issued_credential_event (issued_credential_id, action, actor) VALUES (issued_credential_id, 'issued', p_actor);
  UPDATE wallet.status_list sl SET allocated = sl.allocated + 1,
         full_since = CASE WHEN sl.allocated + 1 >= sl.size * 9 / 10 THEN now() END
   WHERE sl.id = l.id;
  status_list_id := l.id;
  status_idx := candidate;
END $$;

REVOKE ALL ON FUNCTION wallet.education_issuer_of(text, uuid), wallet.prepare_diploma_batch(text, uuid, uuid, text, bytea, jsonb),
  wallet.next_diploma_status(uuid, smallint), wallet.approve_diploma_batch(uuid, uuid, uuid), wallet.store_signed_diplomas(uuid, uuid, jsonb),
  wallet.reject_diploma_batch(uuid, uuid, uuid, text), wallet.set_diploma_status(uuid, uuid, text, text, uuid),
  wallet.new_collection_codes(uuid, uuid, jsonb), wallet.collect_diploma(uuid, bytea), wallet.diplomas_of(uuid),
  wallet.diploma_batches(text, uuid, integer), wallet.diploma_batch_rows(uuid, uuid), wallet.diploma_batch_one(uuid, uuid),
  wallet.diploma_batch_of(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wallet.prepare_diploma_batch(text, uuid, uuid, text, bytea, jsonb), wallet.approve_diploma_batch(uuid, uuid, uuid),
  wallet.store_signed_diplomas(uuid, uuid, jsonb), wallet.reject_diploma_batch(uuid, uuid, uuid, text),
  wallet.set_diploma_status(uuid, uuid, text, text, uuid), wallet.new_collection_codes(uuid, uuid, jsonb),
  wallet.collect_diploma(uuid, bytea), wallet.diplomas_of(uuid), wallet.diploma_batches(text, uuid, integer),
  wallet.diploma_batch_rows(uuid, uuid), wallet.diploma_batch_one(uuid, uuid), wallet.diploma_batch_of(uuid, uuid) TO civora_core_app;

-- Down Migration
DO $$
BEGIN
  IF EXISTS (SELECT FROM wallet.diploma_batch) THEN
    RAISE EXCEPTION 'diploma batches exist: going below this migration would lose them (remove them first)';
  END IF;
END $$;
CREATE OR REPLACE FUNCTION wallet.record_issuance(p_type uuid, p_subject uuid, p_holder_jkt text, p_expires_at timestamptz, p_actor text,
                                       OUT issued_credential_id uuid, OUT status_list_id bigint, OUT status_idx integer)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, wallet AS $$
DECLARE
  t wallet.credential_type%ROWTYPE;
  l wallet.status_list%ROWTYPE;
  u bytea;
  candidate integer;
  tries integer := 0;
BEGIN
  SELECT * INTO t FROM wallet.credential_type ct WHERE ct.id = p_type;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown credential type' USING ERRCODE = '23503'; END IF;
  IF (SELECT i.status FROM wallet.issuer i WHERE i.id = t.issuer_id) <> 'active' THEN
    RAISE EXCEPTION 'issuer not active' USING ERRCODE = '55000';
  END IF;
  IF p_expires_at <= now() OR p_expires_at > now() + make_interval(days => t.validity_days) + interval '1 day' THEN
    RAISE EXCEPTION 'expiry outside the type''s validity' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO l FROM wallet.status_list sl
   WHERE sl.issuer_id = t.issuer_id AND sl.bits = t.status_bits AND sl.full_since IS NULL
   ORDER BY sl.id LIMIT 1 FOR UPDATE;
  IF NOT FOUND THEN
    INSERT INTO wallet.status_list (issuer_id, bits, size, bitmap)
    VALUES (t.issuer_id, t.status_bits, 131072, decode(repeat('00', 131072 * t.status_bits / 8), 'hex'))
    RETURNING * INTO l;
  END IF;
  LOOP
    tries := tries + 1;
    u := uuid_send(gen_random_uuid());     -- bytes 0-3 of a version 4 UUID are random (strong source)
    candidate := (((get_byte(u, 0) & 127) << 24) | (get_byte(u, 1) << 16) | (get_byte(u, 2) << 8) | get_byte(u, 3)) % l.size;
    EXIT WHEN NOT EXISTS (SELECT FROM wallet.issued_credential ic WHERE ic.status_list_id = l.id AND ic.status_idx = candidate);
    IF tries > 64 THEN RAISE EXCEPTION 'no free status index' USING ERRCODE = '53000'; END IF;
  END LOOP;
  INSERT INTO wallet.issued_credential (issuer_id, credential_type_id, subject_person_id, holder_jkt, status_list_id, status_idx, expires_at)
  VALUES (t.issuer_id, t.id, p_subject, p_holder_jkt, l.id, candidate, p_expires_at)
  RETURNING id INTO issued_credential_id;
  INSERT INTO wallet.issued_credential_event (issued_credential_id, action, actor) VALUES (issued_credential_id, 'issued', p_actor);
  UPDATE wallet.status_list sl SET allocated = sl.allocated + 1,
         full_since = CASE WHEN sl.allocated + 1 >= sl.size * 9 / 10 THEN now() END
   WHERE sl.id = l.id;
  status_list_id := l.id;
  status_idx := candidate;
END $$;
DROP FUNCTION wallet.diploma_batch_of(uuid, uuid), wallet.diploma_batch_one(uuid, uuid), wallet.diploma_batch_rows(uuid, uuid),
  wallet.diploma_batches(text, uuid, integer), wallet.diplomas_of(uuid), wallet.collect_diploma(uuid, bytea),
  wallet.new_collection_codes(uuid, uuid, jsonb), wallet.set_diploma_status(uuid, uuid, text, text, uuid),
  wallet.reject_diploma_batch(uuid, uuid, uuid, text), wallet.store_signed_diplomas(uuid, uuid, jsonb),
  wallet.approve_diploma_batch(uuid, uuid, uuid), wallet.next_diploma_status(uuid, smallint),
  wallet.prepare_diploma_batch(text, uuid, uuid, text, bytea, jsonb), wallet.education_issuer_of(text, uuid);
DROP TABLE wallet.diploma_collection_failure, wallet.diploma_event, wallet.diploma, wallet.diploma_batch;
