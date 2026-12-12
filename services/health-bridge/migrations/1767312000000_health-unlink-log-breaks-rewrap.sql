-- Up Migration
-- The engineering gaps the security runbooks named (docs/phase-7/11, R-2, R-3, R-5; record 12). Synthetic data only
-- (decision P7-DEC1).
--
-- 1. R-3: the supervising authority removes a link made to the wrong person's record. The link moves to a history
--    table with the reason and an encrypted note; every consent given through it is revoked; the record's patient
--    sees the removal in their access log and as a notice. Only health.remove_patient_link deletes a link, and it
--    always writes the log entry itself.
CREATE TABLE health.patient_link_removed (
  id                 uuid PRIMARY KEY,
  subject_issuer     text NOT NULL CHECK (length(subject_issuer) BETWEEN 1 AND 255),
  subject            text NOT NULL CHECK (length(subject) BETWEEN 1 AND 255),
  source_patient_id  text NOT NULL CHECK (source_patient_id ~ '^[A-Za-z0-9.-]{1,64}$'),
  method             text NOT NULL CHECK (method IN ('synthetic', 'eid-simulated')),
  loa                text CHECK (loa IN ('substantial', 'high')),
  linked_at          timestamptz NOT NULL,
  removed_at         timestamptz NOT NULL,
  removed_by         text NOT NULL CHECK (length(removed_by) BETWEEN 1 AND 255),
  reason             text NOT NULL CHECK (reason IN ('wrong-person', 'account-compromised', 'other')),
  -- Encrypted with the health field key, bound to patient_link_removed.note:<id> (it may name what was found).
  note               bytea NOT NULL CHECK (length(note) BETWEEN 29 AND 8192),
  consents_revoked   integer NOT NULL CHECK (consents_revoked >= 0),
  CHECK (removed_at >= linked_at)
);
CREATE INDEX patient_link_removed_patient ON health.patient_link_removed (source_patient_id, removed_at DESC);

-- A consent needs a linked account when it is given. The foreign key to patient_link is replaced by this check, so
-- that a link can be removed while its (revoked) consents stay as the record of what was allowed. The link row is
-- locked for the check: a removal running at the same time waits for the consent, then revokes it with the others.
ALTER TABLE health.access_grant DROP CONSTRAINT access_grant_source_patient_id_fkey;
CREATE FUNCTION health.grant_needs_link() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, health AS $$
BEGIN
  PERFORM 1 FROM health.patient_link WHERE source_patient_id = NEW.source_patient_id FOR KEY SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'no account is linked to this record' USING ERRCODE = '23503'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER access_grant_needs_link BEFORE INSERT ON health.access_grant FOR EACH ROW EXECUTE FUNCTION health.grant_needs_link();

ALTER TABLE health.access_log DROP CONSTRAINT access_log_action_check;
ALTER TABLE health.access_log ADD CONSTRAINT access_log_action_check CHECK (action IN ('read', 'search', 'emergency-dataset', 'consent-granted',
  'consent-revoked', 'access-requested', 'emergency-access-opened', 'emergency-access-reviewed', 'account-linked', 'identity-shown', 'account-unlinked'));
ALTER TABLE health.notice DROP CONSTRAINT notice_kind_check;
ALTER TABLE health.notice ADD CONSTRAINT notice_kind_check CHECK (kind IN ('emergency-access', 'access-granted', 'consent-revoked', 'review-overdue', 'anomaly',
  'review-done', 'link-removed'));

-- 4 (below) lets the bridge refresh an eID link's identity digest; nothing else about a link changes, and a link is
-- deleted only by health.remove_patient_link.
ALTER TABLE health.patient_link ADD COLUMN nid_key_version integer CHECK (nid_key_version BETWEEN 1 AND 999);
UPDATE health.patient_link SET nid_key_version = 1 WHERE nid_digest IS NOT NULL;
ALTER TABLE health.patient_link ADD CONSTRAINT patient_link_nid_key_version CHECK ((nid_digest IS NULL) = (nid_key_version IS NULL));
CREATE FUNCTION health.link_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF current_setting('civora.health_unlink', true) IS DISTINCT FROM OLD.id::text THEN
      RAISE EXCEPTION 'a link is removed only through health.remove_patient_link' USING ERRCODE = '55000';
    END IF;
    RETURN OLD;
  END IF;
  IF (to_jsonb(NEW) - ARRAY['loa', 'authenticated_at', 'nid_digest', 'nid_key_version']) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['loa', 'authenticated_at', 'nid_digest', 'nid_key_version'])
     OR OLD.method <> 'eid-simulated' OR NEW.authenticated_at < OLD.authenticated_at THEN
    RAISE EXCEPTION 'a link is only confirmed again through the eID' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER patient_link_change BEFORE UPDATE OR DELETE ON health.patient_link FOR EACH ROW EXECUTE FUNCTION health.link_change();

CREATE FUNCTION health.remove_patient_link(p_link uuid, p_reason text, p_by text, p_note bytea, p_request text, p_at timestamptz,
                                           OUT o_patient text, OUT o_revoked integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, health AS $$
DECLARE
  l health.patient_link;
BEGIN
  SELECT * INTO l FROM health.patient_link WHERE id = p_link FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  UPDATE health.access_grant g SET revoked_at = greatest(p_at, g.created_at) WHERE g.source_patient_id = l.source_patient_id AND g.revoked_at IS NULL;
  GET DIAGNOSTICS o_revoked = ROW_COUNT;
  INSERT INTO health.patient_link_removed (id, subject_issuer, subject, source_patient_id, method, loa, linked_at, removed_at, removed_by, reason, note, consents_revoked)
  VALUES (l.id, l.subject_issuer, l.subject, l.source_patient_id, l.method, l.loa, l.created_at, greatest(p_at, l.created_at), p_by, p_reason, p_note, o_revoked);
  PERFORM set_config('civora.health_unlink', l.id::text, true);
  DELETE FROM health.patient_link WHERE id = l.id;
  PERFORM set_config('civora.health_unlink', '', true);
  -- The record's patient sees the removal; the count is the number of consents it revoked.
  PERFORM health.append_access(l.source_patient_id, 'supervisor', p_by, NULL, 'account-unlinked', NULL, o_revoked, NULL, 'allowed', p_reason,
                               NULL, NULL, NULL, p_request);
  o_patient := l.source_patient_id;
END $$;

-- 2. R-5: a break in the access log is declared, so that checking can go on past it and find the next one. A
--    declaration names one entry (or one checkpoint) as it is stored now, by a fingerprint of its stored bytes, and is
--    signed with the bridge's key: making one needs the database owner and the health signing key. The broken entries
--    stay as they are (the evidence); a declaration no longer matches if they change again.
CREATE TABLE health.log_break (
  id           uuid PRIMARY KEY,
  kind         text NOT NULL CHECK (kind IN ('entry', 'checkpoint')),
  seq          bigint NOT NULL CHECK (seq >= 1),
  fingerprint  bytea NOT NULL CHECK (length(fingerprint) = 32),
  reason       text NOT NULL CHECK (length(reason) BETWEEN 10 AND 500),
  incident     text NOT NULL CHECK (incident ~ '^[A-Za-z0-9._-]{1,64}$'),
  declared_by  text NOT NULL CHECK (length(declared_by) BETWEEN 1 AND 255),
  declared_at  timestamptz NOT NULL DEFAULT now(),
  signature    text NOT NULL CHECK (length(signature) < 4096),
  UNIQUE (kind, seq)
);
CREATE TRIGGER log_break_append_only BEFORE UPDATE OR DELETE ON health.log_break FOR EACH ROW EXECUTE FUNCTION health.refuse_change();

CREATE FUNCTION health.entry_fingerprint(e health.access_log) RETURNS bytea LANGUAGE sql IMMUTABLE AS $$
  SELECT sha256(convert_to('entry', 'UTF8') || coalesce(e.prev_hash, ''::bytea) || e.hash || health.entry_bytes(e))
$$;
CREATE FUNCTION health.break_fingerprint(p_kind text, p_seq bigint) RETURNS bytea LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, health AS $$
  SELECT CASE p_kind
    WHEN 'entry' THEN (SELECT health.entry_fingerprint(l) FROM health.access_log l WHERE l.seq = p_seq)
    WHEN 'checkpoint' THEN (SELECT sha256(convert_to('checkpoint', 'UTF8') || c.hash || convert_to(c.signature, 'UTF8')) FROM health.log_checkpoint c WHERE c.seq = p_seq)
  END
$$;

-- Owner only. An entry can be declared only when it does not follow from the entry stored before it.
CREATE FUNCTION health.declare_log_break(p_id uuid, p_kind text, p_seq bigint, p_reason text, p_incident text, p_by text, p_fingerprint bytea, p_signature text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, health AS $$
DECLARE
  e health.access_log;
  p health.access_log;
BEGIN
  IF health.break_fingerprint(p_kind, p_seq) IS DISTINCT FROM p_fingerprint THEN
    RAISE EXCEPTION 'the declaration does not match the stored % %', p_kind, p_seq USING ERRCODE = '22023';
  END IF;
  IF p_kind = 'entry' THEN
    SELECT * INTO e FROM health.access_log WHERE seq = p_seq;
    SELECT * INTO p FROM health.access_log WHERE seq < p_seq ORDER BY seq DESC LIMIT 1;
    IF e.seq = coalesce(p.seq, 0) + 1 AND e.prev_hash IS NOT DISTINCT FROM p.hash AND e.hash = sha256(coalesce(p.hash, ''::bytea) || health.entry_bytes(e)) THEN
      RAISE EXCEPTION 'entry % follows from the entry before it: nothing to declare', p_seq USING ERRCODE = '22023';
    END IF;
  END IF;
  INSERT INTO health.log_break (id, kind, seq, fingerprint, reason, incident, declared_by, signature)
  VALUES (p_id, p_kind, p_seq, p_fingerprint, p_reason, p_incident, p_by, p_signature);
END $$;

-- Recomputes the whole chain. A declared entry is counted and passed over (checking goes on from its stored hash);
-- ok is false at the first entry that does not follow and is not declared.
DROP FUNCTION health.verify_access_log();
CREATE FUNCTION health.verify_access_log(OUT ok boolean, OUT entries bigint, OUT first_bad bigint, OUT declared bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, health AS $$
DECLARE
  e      health.access_log;
  v_prev bytea := NULL;
  v_seq  bigint := 0;
BEGIN
  ok := true; first_bad := NULL; entries := 0; declared := 0;
  FOR e IN SELECT * FROM health.access_log ORDER BY seq LOOP
    entries := entries + 1;
    IF e.seq <> v_seq + 1 OR e.prev_hash IS DISTINCT FROM v_prev OR e.hash <> sha256(coalesce(v_prev, ''::bytea) || health.entry_bytes(e)) THEN
      IF EXISTS (SELECT 1 FROM health.log_break b WHERE b.kind = 'entry' AND b.seq = e.seq AND b.fingerprint = health.entry_fingerprint(e)) THEN
        declared := declared + 1;
      ELSE
        ok := false; first_bad := e.seq; RETURN;
      END IF;
    END IF;
    v_seq := e.seq;
    v_prev := e.hash;
  END LOOP;
END $$;

-- 3. R-2: after the health field key is rotated, the encrypted columns are re-encrypted ("rewrapped") with the new
--    key version. Only the owner may do it, through this function, which changes the one sealed value it names
--    (compare and swap) and nothing else, and records the change. The triggers that otherwise forbid any change to
--    those columns let this one through.
CREATE TABLE health.field_rewrap (
  id        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  field     text NOT NULL CHECK (field IN ('break_glass_event.justification', 'break_glass_event.review_note', 'patient_link_removed.note')),
  row_id    uuid NOT NULL,
  from_key  text NOT NULL CHECK (from_key ~ '^[a-z0-9:.-]{1,32}$'),
  to_key    text NOT NULL CHECK (to_key ~ '^[a-z0-9:.-]{1,32}$'),
  at        timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER field_rewrap_append_only BEFORE UPDATE OR DELETE ON health.field_rewrap FOR EACH ROW EXECUTE FUNCTION health.refuse_change();

-- True when the current statement is the owner's rewrap of exactly this field of this row.
CREATE FUNCTION health.rewrapping(p_relid oid, p_field text, p_id uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT current_setting('civora.health_rewrap', true) = p_field || ':' || p_id::text
     AND current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c WHERE c.oid = p_relid)
$$;

CREATE OR REPLACE FUNCTION health.break_glass_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'break_glass_event rows are never deleted' USING ERRCODE = '55000'; END IF;
  IF health.rewrapping(TG_RELID, 'break_glass_event.justification', OLD.id) AND (to_jsonb(NEW) - 'justification') = (to_jsonb(OLD) - 'justification') THEN
    RETURN NEW;
  END IF;
  IF health.rewrapping(TG_RELID, 'break_glass_event.review_note', OLD.id) AND OLD.review_note IS NOT NULL AND NEW.review_note IS NOT NULL
     AND (to_jsonb(NEW) - 'review_note') = (to_jsonb(OLD) - 'review_note') THEN
    RETURN NEW;
  END IF;
  IF (NEW.id, NEW.practitioner_id, NEW.clinic_tenant, NEW.client_id, NEW.source_patient_id, NEW.justification, NEW.resource_types, NEW.started_at, NEW.expires_at,
      NEW.supervisor_notified_at, NEW.patient_notified_at, NEW.review_due_at)
     IS DISTINCT FROM (OLD.id, OLD.practitioner_id, OLD.clinic_tenant, OLD.client_id, OLD.source_patient_id, OLD.justification, OLD.resource_types, OLD.started_at, OLD.expires_at,
      OLD.supervisor_notified_at, OLD.patient_notified_at, OLD.review_due_at)
     OR (OLD.reviewed_at IS NOT NULL AND (NEW.reviewed_at, NEW.reviewer, NEW.review_outcome, NEW.review_note) IS DISTINCT FROM (OLD.reviewed_at, OLD.reviewer, OLD.review_outcome, OLD.review_note))
     OR (OLD.overdue_flagged_at IS NOT NULL AND NEW.overdue_flagged_at IS DISTINCT FROM OLD.overdue_flagged_at) THEN
    RAISE EXCEPTION 'an emergency access is only reviewed, once' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION health.link_removed_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND health.rewrapping(TG_RELID, 'patient_link_removed.note', OLD.id) AND (to_jsonb(NEW) - 'note') = (to_jsonb(OLD) - 'note') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'patient_link_removed is append-only' USING ERRCODE = '55000';
END $$;
CREATE TRIGGER patient_link_removed_change BEFORE UPDATE OR DELETE ON health.patient_link_removed FOR EACH ROW EXECUTE FUNCTION health.link_removed_change();
CREATE TRIGGER patient_link_removed_no_truncate BEFORE TRUNCATE ON health.patient_link_removed FOR EACH STATEMENT EXECUTE FUNCTION health.refuse_change();

CREATE FUNCTION health.rewrap_sealed(p_field text, p_id uuid, p_old bytea, p_new bytea, p_from text, p_to text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, health AS $$
DECLARE
  n integer;
BEGIN
  IF p_old IS NULL OR p_new IS NULL OR p_new = p_old THEN RAISE EXCEPTION 'rewrap: a new sealed value is required' USING ERRCODE = '22023'; END IF;
  PERFORM set_config('civora.health_rewrap', p_field || ':' || p_id::text, true);
  IF p_field = 'break_glass_event.justification' THEN
    UPDATE health.break_glass_event SET justification = p_new WHERE id = p_id AND justification = p_old;
  ELSIF p_field = 'break_glass_event.review_note' THEN
    UPDATE health.break_glass_event SET review_note = p_new WHERE id = p_id AND review_note = p_old;
  ELSIF p_field = 'patient_link_removed.note' THEN
    UPDATE health.patient_link_removed SET note = p_new WHERE id = p_id AND note = p_old;
  ELSE
    RAISE EXCEPTION 'rewrap: unknown field %', p_field USING ERRCODE = '22023';
  END IF;
  GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM set_config('civora.health_rewrap', '', true);
  IF n = 1 THEN INSERT INTO health.field_rewrap (field, row_id, from_key, to_key) VALUES (p_field, p_id, p_from, p_to); END IF;
  RETURN n = 1;
END $$;

-- 4. R-2: after the health code key is rotated, an eID link's identity digest is made again the next time its person
--    confirms the link at the eID (the identifier is never stored, so it cannot be recomputed without them).
ALTER TABLE health.link_attempt DROP CONSTRAINT link_attempt_outcome_check;
ALTER TABLE health.link_attempt ADD CONSTRAINT link_attempt_outcome_check CHECK (outcome IN ('linked', 'reconfirmed', 'eid-rejected', 'eid-unavailable', 'no-record',
  'already-linked', 'record-linked-elsewhere'));

REVOKE ALL ON health.patient_link_removed, health.log_break, health.field_rewrap FROM PUBLIC;
REVOKE ALL ON FUNCTION health.remove_patient_link(uuid, text, text, bytea, text, timestamptz), health.declare_log_break(uuid, text, bigint, text, text, text, bytea, text),
  health.rewrap_sealed(text, uuid, bytea, bytea, text, text), health.break_fingerprint(text, bigint), health.verify_access_log(), health.grant_needs_link(),
  health.entry_fingerprint(health.access_log), health.rewrapping(oid, text, uuid), health.link_change(), health.link_removed_change() FROM PUBLIC;
GRANT SELECT ON health.patient_link_removed, health.log_break, health.field_rewrap TO civora_health_app;
GRANT UPDATE (loa, authenticated_at, nid_digest, nid_key_version) ON health.patient_link TO civora_health_app;
GRANT EXECUTE ON FUNCTION health.remove_patient_link(uuid, text, text, bytea, text, timestamptz), health.break_fingerprint(text, bigint), health.verify_access_log(),
  health.rewrapping(oid, text, uuid) TO civora_health_app;
-- Not granted to the bridge: health.declare_log_break and health.rewrap_sealed (owner only).

-- Down Migration
-- Refused when the log, the notices or the link attempts already hold the new kinds (the log is append-only by design).
ALTER TABLE health.link_attempt DROP CONSTRAINT link_attempt_outcome_check;
ALTER TABLE health.link_attempt ADD CONSTRAINT link_attempt_outcome_check CHECK (outcome IN ('linked', 'eid-rejected', 'eid-unavailable', 'no-record',
  'already-linked', 'record-linked-elsewhere'));
DROP FUNCTION health.rewrap_sealed(text, uuid, bytea, bytea, text, text);
DROP TRIGGER patient_link_removed_change ON health.patient_link_removed;
DROP FUNCTION health.link_removed_change();
CREATE OR REPLACE FUNCTION health.break_glass_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'break_glass_event rows are never deleted' USING ERRCODE = '55000'; END IF;
  IF (NEW.id, NEW.practitioner_id, NEW.clinic_tenant, NEW.client_id, NEW.source_patient_id, NEW.justification, NEW.resource_types, NEW.started_at, NEW.expires_at,
      NEW.supervisor_notified_at, NEW.patient_notified_at, NEW.review_due_at)
     IS DISTINCT FROM (OLD.id, OLD.practitioner_id, OLD.clinic_tenant, OLD.client_id, OLD.source_patient_id, OLD.justification, OLD.resource_types, OLD.started_at, OLD.expires_at,
      OLD.supervisor_notified_at, OLD.patient_notified_at, OLD.review_due_at)
     OR (OLD.reviewed_at IS NOT NULL AND (NEW.reviewed_at, NEW.reviewer, NEW.review_outcome, NEW.review_note) IS DISTINCT FROM (OLD.reviewed_at, OLD.reviewer, OLD.review_outcome, OLD.review_note))
     OR (OLD.overdue_flagged_at IS NOT NULL AND NEW.overdue_flagged_at IS DISTINCT FROM OLD.overdue_flagged_at) THEN
    RAISE EXCEPTION 'an emergency access is only reviewed, once' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END $$;
DROP FUNCTION health.rewrapping(oid, text, uuid);
DROP TABLE health.field_rewrap;
DROP FUNCTION health.verify_access_log();
CREATE FUNCTION health.verify_access_log(OUT ok boolean, OUT entries bigint, OUT first_bad bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, health AS $$
DECLARE
  e      health.access_log;
  v_prev bytea := NULL;
  v_n    bigint := 0;
BEGIN
  ok := true; first_bad := NULL;
  FOR e IN SELECT * FROM health.access_log ORDER BY seq LOOP
    v_n := v_n + 1;
    IF e.seq <> v_n OR e.prev_hash IS DISTINCT FROM v_prev OR e.hash <> sha256(coalesce(v_prev, ''::bytea) || health.entry_bytes(e)) THEN
      ok := false; first_bad := e.seq; entries := v_n; RETURN;
    END IF;
    v_prev := e.hash;
  END LOOP;
  entries := v_n;
END $$;
REVOKE ALL ON FUNCTION health.verify_access_log() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION health.verify_access_log() TO civora_health_app;
DROP FUNCTION health.declare_log_break(uuid, text, bigint, text, text, text, bytea, text);
DROP FUNCTION health.break_fingerprint(text, bigint);
DROP FUNCTION health.entry_fingerprint(health.access_log);
DROP TABLE health.log_break;
DROP FUNCTION health.remove_patient_link(uuid, text, text, bytea, text, timestamptz);
DROP TRIGGER patient_link_change ON health.patient_link;
DROP FUNCTION health.link_change();
REVOKE UPDATE (loa, authenticated_at, nid_digest, nid_key_version) ON health.patient_link FROM civora_health_app;
ALTER TABLE health.patient_link DROP CONSTRAINT patient_link_nid_key_version, DROP COLUMN nid_key_version;
ALTER TABLE health.notice DROP CONSTRAINT notice_kind_check;
ALTER TABLE health.notice ADD CONSTRAINT notice_kind_check CHECK (kind IN ('emergency-access', 'access-granted', 'consent-revoked', 'review-overdue', 'anomaly', 'review-done'));
ALTER TABLE health.access_log DROP CONSTRAINT access_log_action_check;
ALTER TABLE health.access_log ADD CONSTRAINT access_log_action_check CHECK (action IN ('read', 'search', 'emergency-dataset', 'consent-granted',
  'consent-revoked', 'access-requested', 'emergency-access-opened', 'emergency-access-reviewed', 'account-linked', 'identity-shown'));
DROP TRIGGER access_grant_needs_link ON health.access_grant;
DROP FUNCTION health.grant_needs_link();
-- Refused when a revoked consent outlived its link (the foreign key needs every consent's record to be linked).
ALTER TABLE health.access_grant ADD CONSTRAINT access_grant_source_patient_id_fkey FOREIGN KEY (source_patient_id) REFERENCES health.patient_link (source_patient_id);
DROP TABLE health.patient_link_removed;
