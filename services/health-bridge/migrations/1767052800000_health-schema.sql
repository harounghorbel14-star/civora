-- Up Migration
-- Phase 7 (P7-A1, P7-DB2, P7-DB3, P7-D5; founder conditions P7-C5, P7-C8). The health-bridge's own database, on the
-- health cluster (pg-health, the Tier T0 zone of ADR-003 and ADR-018). The core has no account on this cluster and no
-- network route to it (threat T-48).
--
-- Bridge mode (J6 step 4): clinical content is never stored here. The bridge passes FHIR resources from the record
-- source to the clinic and keeps only who asked for which kind of resource, when, why and with what outcome.
-- Two free-text fields may carry clinical words (an emergency justification, a review note): they are encrypted with
-- the health field key before they reach the database (field-level encryption, Phase 0 §10.1).
-- Synthetic data only (decision P7-DEC1): no real patient, clinician or clinic.
CREATE SCHEMA health;
COMMENT ON SCHEMA health IS 'health-bridge (Phase 7). Tier T0 zone, metadata only: links, consents, emergency accesses, the hash-chained access log, notices. No clinical content.';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'civora_health_app') THEN
    CREATE ROLE civora_health_app NOLOGIN NOBYPASSRLS;
  END IF;
END $$;

-- A citizen's account and the patient it stands for in the record source. Created through the synthetic link only
-- (dev and test, P7-DEC1); how a real account is matched to a real record is open question Q7-11.
CREATE TABLE health.patient_link (
  id                 uuid PRIMARY KEY,
  subject_issuer     text NOT NULL CHECK (length(subject_issuer) BETWEEN 1 AND 255),
  subject            text NOT NULL CHECK (length(subject) BETWEEN 1 AND 255),
  source_patient_id  text NOT NULL CHECK (source_patient_id ~ '^[A-Za-z0-9.-]{1,64}$'),
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (subject_issuer, subject),
  UNIQUE (source_patient_id)
);

-- P7-DB2: a patient's consent that one clinician may read some resource types, for treatment, for a time (J6 step 1).
-- The receipt is a JWS signed with the bridge's key; the patient code is what the patient gives the clinic.
CREATE TABLE health.access_grant (
  id                 uuid PRIMARY KEY,
  source_patient_id  text NOT NULL REFERENCES health.patient_link (source_patient_id),
  practitioner_id    text NOT NULL CHECK (practitioner_id ~ '^PR-[0-9]{8}$'),
  purpose            text NOT NULL CHECK (purpose = 'TREAT'),
  resource_types     text[] NOT NULL CHECK (cardinality(resource_types) BETWEEN 1 AND 4
                       AND resource_types <@ ARRAY['AllergyIntolerance', 'MedicationRequest', 'MedicationStatement', 'Condition']),
  valid_from         timestamptz NOT NULL,
  valid_until        timestamptz NOT NULL,
  patient_code       text NOT NULL UNIQUE CHECK (patient_code ~ '^[A-HJ-NP-Z2-9]{10}$'),
  receipt            text NOT NULL CHECK (length(receipt) < 4096),
  fhir_consent_id    text CHECK (length(fhir_consent_id) <= 64),
  created_at         timestamptz NOT NULL DEFAULT now(),
  revoked_at         timestamptz,
  -- When the FHIR Consent was set inactive after a revocation. A revocation never waits for the FHIR store: it takes
  -- effect here at once (every read checks this table) and the FHIR copy follows (the bridge's revocation sync).
  fhir_inactive_at   timestamptz,
  CHECK (valid_until > valid_from AND valid_until <= valid_from + interval '30 days'),
  CHECK (revoked_at IS NULL OR revoked_at >= created_at)
);
CREATE INDEX access_grant_patient ON health.access_grant (source_patient_id, created_at DESC);

-- P7-DB3: an emergency access (break-glass, J6 step 6; T-49). The justification and the review note are encrypted.
CREATE TABLE health.break_glass_event (
  id                     uuid PRIMARY KEY,
  practitioner_id        text NOT NULL CHECK (practitioner_id ~ '^PR-[0-9]{8}$'),
  clinic_tenant          uuid NOT NULL,
  client_id              text NOT NULL CHECK (length(client_id) <= 255),
  source_patient_id      text NOT NULL CHECK (source_patient_id ~ '^[A-Za-z0-9.-]{1,64}$'),
  justification          bytea NOT NULL CHECK (length(justification) BETWEEN 29 AND 4096),
  resource_types         text[] NOT NULL,
  started_at             timestamptz NOT NULL,
  expires_at             timestamptz NOT NULL,
  supervisor_notified_at timestamptz NOT NULL,
  patient_notified_at    timestamptz NOT NULL,
  review_due_at          timestamptz NOT NULL,
  reviewed_at            timestamptz,
  reviewer               text CHECK (length(reviewer) <= 255),
  review_outcome         text CHECK (review_outcome IN ('justified', 'not-justified')),
  review_note            bytea CHECK (length(review_note) <= 4096),
  overdue_flagged_at     timestamptz,
  CHECK (expires_at > started_at AND expires_at <= started_at + interval '4 hours'),
  CHECK (review_due_at > started_at),
  CHECK ((reviewed_at IS NULL) = (review_outcome IS NULL) AND (reviewed_at IS NULL) = (reviewer IS NULL))
);
CREATE INDEX break_glass_review ON health.break_glass_event (review_due_at) WHERE reviewed_at IS NULL;

-- Tokens the bridge issued to a clinic (SMART-style, P7-A3). The token's jti is the id; every FHIR read looks it up.
CREATE TABLE health.issued_token (
  id                 uuid PRIMARY KEY,
  kind               text NOT NULL CHECK (kind IN ('consent', 'emergency')),
  grant_id           uuid REFERENCES health.access_grant (id),
  break_glass_id     uuid REFERENCES health.break_glass_event (id),
  practitioner_id    text NOT NULL CHECK (practitioner_id ~ '^PR-[0-9]{8}$'),
  clinic_tenant      uuid NOT NULL,
  client_id          text NOT NULL CHECK (length(client_id) <= 255),
  source_patient_id  text NOT NULL,
  resource_types     text[] NOT NULL,
  purpose            text NOT NULL CHECK (purpose IN ('TREAT', 'ETREAT')),
  issued_at          timestamptz NOT NULL,
  expires_at         timestamptz NOT NULL CHECK (expires_at > issued_at),
  CHECK ((kind = 'consent') = (grant_id IS NOT NULL) AND (kind = 'emergency') = (break_glass_id IS NOT NULL))
);

-- P7-F2: every access request from a clinic, granted or refused.
CREATE TABLE health.access_request (
  id                 uuid PRIMARY KEY,
  practitioner_id    text NOT NULL CHECK (length(practitioner_id) <= 64),
  clinic_tenant      uuid NOT NULL,
  client_id          text NOT NULL CHECK (length(client_id) <= 255),
  source_patient_id  text,
  purpose            text NOT NULL CHECK (purpose IN ('TREAT', 'ETREAT')),
  resource_types     text[] NOT NULL,
  outcome            text NOT NULL CHECK (outcome IN ('granted', 'refused')),
  refusal            text CHECK (refusal IN ('unknown-patient', 'no-consent', 'licence', 'policy', 'types-not-granted')),
  grant_id           uuid REFERENCES health.access_grant (id),
  token_id           uuid REFERENCES health.issued_token (id),
  created_at         timestamptz NOT NULL,
  CHECK ((outcome = 'refused') = (refusal IS NOT NULL))
);
CREATE INDEX access_request_practitioner ON health.access_request (practitioner_id, created_at DESC);

-- P7-D5, P7-AC2, P7-C5: the patient access log. Every read, search, emergency dataset, consent change, access request
-- and review, allowed or refused, in one hash chain: hash = sha256(prev_hash || canonical entry). Never updated or
-- deleted (trigger); written only through health.append_access; checked by health.verify_access_log. The bridge signs
-- the head of the chain at intervals (health.log_checkpoint), so that rewriting the chain also needs the bridge's key.
CREATE TABLE health.access_log (
  seq                bigint PRIMARY KEY CHECK (seq >= 1),
  at                 timestamptz NOT NULL,
  source_patient_id  text NOT NULL CHECK (length(source_patient_id) <= 64),
  actor_kind         text NOT NULL CHECK (actor_kind IN ('patient', 'practitioner', 'supervisor', 'system')),
  actor_id           text NOT NULL CHECK (length(actor_id) <= 255),
  clinic_tenant      uuid,
  action             text NOT NULL CHECK (action IN ('read', 'search', 'emergency-dataset', 'consent-granted', 'consent-revoked',
                       'access-requested', 'emergency-access-opened', 'emergency-access-reviewed')),
  resource_type      text CHECK (length(resource_type) <= 64),
  resource_count     integer CHECK (resource_count >= 0),
  purpose            text CHECK (purpose IN ('TREAT', 'ETREAT')),
  outcome            text NOT NULL CHECK (outcome IN ('allowed', 'refused')),
  reason             text CHECK (length(reason) <= 64),
  grant_id           uuid,
  break_glass_id     uuid,
  token_id           uuid,
  request_id         text CHECK (length(request_id) <= 128),
  prev_hash          bytea CHECK (length(prev_hash) = 32),
  hash               bytea NOT NULL CHECK (length(hash) = 32),
  CHECK ((seq = 1) = (prev_hash IS NULL))
);
CREATE INDEX access_log_patient ON health.access_log (source_patient_id, seq DESC);

CREATE TABLE health.log_checkpoint (
  seq        bigint PRIMARY KEY REFERENCES health.access_log (seq),
  hash       bytea NOT NULL CHECK (length(hash) = 32),
  signature  text NOT NULL CHECK (length(signature) < 2048),
  at         timestamptz NOT NULL DEFAULT now()
);

-- Which access-log entries were copied to the FHIR store as AuditEvent (P7-DB1); the log itself never changes.
CREATE TABLE health.audit_mirror (
  seq          bigint PRIMARY KEY REFERENCES health.access_log (seq),
  fhir_id      text NOT NULL CHECK (length(fhir_id) <= 64),
  mirrored_at  timestamptz NOT NULL DEFAULT now()
);

-- Notices to the patient (keyed by the record-source patient, so an unlinked patient sees them once linked) and to the
-- supervising authority (Q7-6). They point to an event; they never carry clinical content.
CREATE TABLE health.notice (
  id                 uuid PRIMARY KEY,
  recipient_kind     text NOT NULL CHECK (recipient_kind IN ('patient', 'supervisor')),
  source_patient_id  text,
  kind               text NOT NULL CHECK (kind IN ('emergency-access', 'access-granted', 'consent-revoked', 'review-overdue', 'anomaly', 'review-done')),
  ref_id             uuid NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  read_at            timestamptz,
  CHECK ((recipient_kind = 'patient') = (source_patient_id IS NOT NULL))
);
CREATE INDEX notice_patient ON health.notice (source_patient_id, created_at DESC) WHERE recipient_kind = 'patient';
CREATE INDEX notice_supervisor ON health.notice (created_at DESC) WHERE recipient_kind = 'supervisor';

-- P7-SEC4: anomalies seen by the bridge's rules, for the supervising authority.
CREATE TABLE health.anomaly (
  id               uuid PRIMARY KEY,
  rule             text NOT NULL CHECK (rule IN ('emergency-burst', 'refusal-burst', 'review-overdue', 'read-after-revocation')),
  practitioner_id  text CHECK (length(practitioner_id) <= 64),
  ref_id           uuid,
  observed_at      timestamptz NOT NULL DEFAULT now(),
  details          jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (octet_length(details::text) < 2000),
  acknowledged_at  timestamptz
);

-- DPoP proof identifiers already seen (RFC 9449 replay protection), as in the core.
CREATE TABLE health.dpop_jti (
  digest      bytea PRIMARY KEY CHECK (length(digest) = 32),
  expires_at  timestamptz NOT NULL
);

-- Append-only tables: nothing rewrites history.
CREATE FUNCTION health.refuse_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = '55000';
END $$;
CREATE TRIGGER access_log_append_only BEFORE UPDATE OR DELETE ON health.access_log FOR EACH ROW EXECUTE FUNCTION health.refuse_change();
CREATE TRIGGER access_log_no_truncate BEFORE TRUNCATE ON health.access_log FOR EACH STATEMENT EXECUTE FUNCTION health.refuse_change();
CREATE TRIGGER log_checkpoint_append_only BEFORE UPDATE OR DELETE ON health.log_checkpoint FOR EACH ROW EXECUTE FUNCTION health.refuse_change();
CREATE TRIGGER access_request_append_only BEFORE UPDATE OR DELETE ON health.access_request FOR EACH ROW EXECUTE FUNCTION health.refuse_change();
CREATE TRIGGER issued_token_append_only BEFORE UPDATE OR DELETE ON health.issued_token FOR EACH ROW EXECUTE FUNCTION health.refuse_change();

-- A grant is revoked once; nothing else about it changes after it is made (except the FHIR id and the FHIR sync time, each set once).
CREATE FUNCTION health.grant_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'access_grant rows are never deleted' USING ERRCODE = '55000'; END IF;
  IF (NEW.id, NEW.source_patient_id, NEW.practitioner_id, NEW.purpose, NEW.resource_types, NEW.valid_from, NEW.valid_until, NEW.patient_code, NEW.receipt, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.source_patient_id, OLD.practitioner_id, OLD.purpose, OLD.resource_types, OLD.valid_from, OLD.valid_until, OLD.patient_code, OLD.receipt, OLD.created_at)
     OR (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at)
     OR (OLD.fhir_consent_id IS NOT NULL AND NEW.fhir_consent_id IS DISTINCT FROM OLD.fhir_consent_id)
     OR (OLD.fhir_inactive_at IS NOT NULL AND NEW.fhir_inactive_at IS DISTINCT FROM OLD.fhir_inactive_at)
     OR (NEW.fhir_inactive_at IS NOT NULL AND NEW.revoked_at IS NULL) THEN
    RAISE EXCEPTION 'a consent is only revoked, once' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER access_grant_change BEFORE UPDATE OR DELETE ON health.access_grant FOR EACH ROW EXECUTE FUNCTION health.grant_change();

-- An emergency access is reviewed once, and the overdue flag is set once; the rest never changes.
CREATE FUNCTION health.break_glass_change() RETURNS trigger LANGUAGE plpgsql AS $$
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
CREATE TRIGGER break_glass_change BEFORE UPDATE OR DELETE ON health.break_glass_event FOR EACH ROW EXECUTE FUNCTION health.break_glass_change();

-- The canonical bytes an entry's hash covers: a JSON object (jsonb's text form orders keys deterministically), with the
-- time in UTC to the microsecond.
CREATE FUNCTION health.entry_bytes(e health.access_log) RETURNS bytea LANGUAGE sql IMMUTABLE AS $$
  SELECT convert_to(jsonb_build_object(
    'seq', e.seq, 'at', to_char(e.at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), 'patient', e.source_patient_id,
    'actorKind', e.actor_kind, 'actor', e.actor_id, 'clinic', e.clinic_tenant, 'action', e.action, 'resourceType', e.resource_type,
    'count', e.resource_count, 'purpose', e.purpose, 'outcome', e.outcome, 'reason', e.reason, 'grant', e.grant_id,
    'breakGlass', e.break_glass_id, 'token', e.token_id, 'request', e.request_id)::text, 'UTF8')
$$;

CREATE FUNCTION health.append_access(p_patient text, p_actor_kind text, p_actor text, p_clinic uuid, p_action text, p_resource_type text,
                                     p_count integer, p_purpose text, p_outcome text, p_reason text, p_grant uuid, p_break_glass uuid,
                                     p_token uuid, p_request text)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, health AS $$
DECLARE
  v_last health.access_log;
  v_new  health.access_log;
BEGIN
  -- One writer at a time: the chain is global, so entries are numbered and linked in one order.
  PERFORM pg_advisory_xact_lock(hashtext('health.access_log'));
  SELECT * INTO v_last FROM health.access_log ORDER BY seq DESC LIMIT 1;
  v_new.seq := coalesce(v_last.seq, 0) + 1;
  v_new.at := clock_timestamp();
  v_new.source_patient_id := p_patient; v_new.actor_kind := p_actor_kind; v_new.actor_id := p_actor; v_new.clinic_tenant := p_clinic;
  v_new.action := p_action; v_new.resource_type := p_resource_type; v_new.resource_count := p_count; v_new.purpose := p_purpose;
  v_new.outcome := p_outcome; v_new.reason := p_reason; v_new.grant_id := p_grant; v_new.break_glass_id := p_break_glass;
  v_new.token_id := p_token; v_new.request_id := p_request; v_new.prev_hash := v_last.hash;
  v_new.hash := sha256(coalesce(v_last.hash, ''::bytea) || health.entry_bytes(v_new));
  INSERT INTO health.access_log VALUES (v_new.*);
  RETURN v_new.seq;
END $$;

-- Recomputes the whole chain. ok is false at the first entry whose link or hash does not match.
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

REVOKE ALL ON ALL TABLES IN SCHEMA health FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA health FROM PUBLIC;
GRANT USAGE ON SCHEMA health TO civora_health_app;
GRANT SELECT, INSERT ON health.patient_link TO civora_health_app;
GRANT SELECT, INSERT ON health.access_grant TO civora_health_app;
GRANT UPDATE (revoked_at, fhir_consent_id, fhir_inactive_at) ON health.access_grant TO civora_health_app;
GRANT SELECT, INSERT ON health.break_glass_event TO civora_health_app;
GRANT UPDATE (reviewed_at, reviewer, review_outcome, review_note, overdue_flagged_at) ON health.break_glass_event TO civora_health_app;
GRANT SELECT, INSERT ON health.issued_token, health.access_request, health.log_checkpoint, health.audit_mirror TO civora_health_app;
GRANT SELECT ON health.access_log TO civora_health_app;
GRANT SELECT, INSERT ON health.notice TO civora_health_app;
GRANT UPDATE (read_at) ON health.notice TO civora_health_app;
GRANT SELECT, INSERT ON health.anomaly TO civora_health_app;
GRANT UPDATE (acknowledged_at) ON health.anomaly TO civora_health_app;
GRANT SELECT, INSERT, DELETE ON health.dpop_jti TO civora_health_app;
GRANT EXECUTE ON FUNCTION health.append_access(text, text, text, uuid, text, text, integer, text, text, text, uuid, uuid, uuid, text),
  health.verify_access_log() TO civora_health_app;

-- Down Migration
DROP SCHEMA IF EXISTS health CASCADE;
