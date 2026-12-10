-- Up Migration
-- Privacy findings PR-1 and PR-2 (docs/phase-7/06; record 09). Synthetic data only (decision P7-DEC1).
--
-- 1. PR-1: an account is linked to a record through the (SIMULATED) national eID. The link says how it was made; an eID
--    link keeps the assurance level, the time of the authentication at the eID, and a keyed digest of the national
--    identifier (HMAC with the health code key, in the health key service): one national identity links to one account,
--    and the identifier itself is never stored. Existing links are synthetic dev and test links.
ALTER TABLE health.patient_link
  ADD COLUMN method text NOT NULL DEFAULT 'synthetic' CHECK (method IN ('synthetic', 'eid-simulated')),
  ADD COLUMN loa text CHECK (loa IN ('substantial', 'high')),
  ADD COLUMN authenticated_at timestamptz,
  ADD COLUMN nid_digest text UNIQUE CHECK (nid_digest ~ '^[0-9a-f]{64}$');
ALTER TABLE health.patient_link ALTER COLUMN method DROP DEFAULT;
ALTER TABLE health.patient_link ADD CONSTRAINT patient_link_eid_fields
  CHECK ((method = 'eid-simulated') = (nid_digest IS NOT NULL) AND (nid_digest IS NULL) = (loa IS NULL) AND (loa IS NULL) = (authenticated_at IS NULL));

-- A link attempt: started by one account, completed by the same account with the state the eID returned, once, within
-- ten minutes. The state is kept as a SHA-256 digest; the nonce and the PKCE verifier are useless without the code,
-- which only the person's browser receives.
CREATE TABLE health.link_attempt (
  id              uuid PRIMARY KEY,
  subject_issuer  text NOT NULL CHECK (length(subject_issuer) BETWEEN 1 AND 255),
  subject         text NOT NULL CHECK (length(subject) BETWEEN 1 AND 255),
  state_hash      text NOT NULL UNIQUE CHECK (state_hash ~ '^[0-9a-f]{64}$'),
  nonce           text NOT NULL CHECK (nonce ~ '^[A-Za-z0-9_-]{43}$'),
  code_verifier   text NOT NULL CHECK (code_verifier ~ '^[A-Za-z0-9_-]{43}$'),
  created_at      timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL,
  used_at         timestamptz,
  outcome         text CHECK (outcome IN ('linked', 'eid-rejected', 'eid-unavailable', 'no-record', 'already-linked', 'record-linked-elsewhere')),
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '15 minutes'),
  CHECK (used_at IS NOT NULL OR outcome IS NULL)
);
CREATE INDEX link_attempt_subject ON health.link_attempt (subject_issuer, subject, created_at DESC);

-- 2. PR-2: before an emergency access, the clinic sees the patient's name and year of birth and confirms it is the
--    person in front of them. The check is what the emergency access then opens: one check, one access, ten minutes.
CREATE TABLE health.identity_check (
  id                 uuid PRIMARY KEY,
  practitioner_id    text NOT NULL CHECK (practitioner_id ~ '^PR-[0-9]{8}$'),
  clinic_tenant      uuid NOT NULL,
  source_patient_id  text NOT NULL CHECK (source_patient_id ~ '^[A-Za-z0-9.-]{1,64}$'),
  created_at         timestamptz NOT NULL DEFAULT now(),
  expires_at         timestamptz NOT NULL,
  break_glass_id     uuid UNIQUE REFERENCES health.break_glass_event (id),
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '15 minutes')
);
CREATE INDEX identity_check_practitioner ON health.identity_check (practitioner_id, created_at DESC);
CREATE FUNCTION health.identity_check_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'identity_check rows are never deleted' USING ERRCODE = '55000'; END IF;
  IF (NEW.id, NEW.practitioner_id, NEW.clinic_tenant, NEW.source_patient_id, NEW.created_at, NEW.expires_at)
     IS DISTINCT FROM (OLD.id, OLD.practitioner_id, OLD.clinic_tenant, OLD.source_patient_id, OLD.created_at, OLD.expires_at)
     OR OLD.break_glass_id IS NOT NULL THEN
    RAISE EXCEPTION 'an identity check is only used, once' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER identity_check_change BEFORE UPDATE OR DELETE ON health.identity_check FOR EACH ROW EXECUTE FUNCTION health.identity_check_change();

-- 3. The patient's log names both: the link of their account, and each time their identity was shown to a clinic.
ALTER TABLE health.access_log DROP CONSTRAINT access_log_action_check;
ALTER TABLE health.access_log ADD CONSTRAINT access_log_action_check CHECK (action IN ('read', 'search', 'emergency-dataset', 'consent-granted',
  'consent-revoked', 'access-requested', 'emergency-access-opened', 'emergency-access-reviewed', 'account-linked', 'identity-shown'));
-- A clinician who looks up identities without opening emergency accesses is shown to the supervising authority.
ALTER TABLE health.anomaly DROP CONSTRAINT anomaly_rule_check;
ALTER TABLE health.anomaly ADD CONSTRAINT anomaly_rule_check CHECK (rule IN ('emergency-burst', 'refusal-burst', 'review-overdue', 'read-after-revocation',
  'identity-lookup-burst'));

GRANT SELECT, INSERT ON health.link_attempt TO civora_health_app;
GRANT UPDATE (used_at, outcome) ON health.link_attempt TO civora_health_app;
GRANT SELECT, INSERT ON health.identity_check TO civora_health_app;
GRANT UPDATE (break_glass_id) ON health.identity_check TO civora_health_app;

-- Down Migration
-- Refused when the log or the anomalies already hold the new kinds (the log is append-only by design).
ALTER TABLE health.anomaly DROP CONSTRAINT anomaly_rule_check;
ALTER TABLE health.anomaly ADD CONSTRAINT anomaly_rule_check CHECK (rule IN ('emergency-burst', 'refusal-burst', 'review-overdue', 'read-after-revocation'));
ALTER TABLE health.access_log DROP CONSTRAINT access_log_action_check;
ALTER TABLE health.access_log ADD CONSTRAINT access_log_action_check CHECK (action IN ('read', 'search', 'emergency-dataset', 'consent-granted',
  'consent-revoked', 'access-requested', 'emergency-access-opened', 'emergency-access-reviewed'));
DROP TABLE health.identity_check;
DROP FUNCTION health.identity_check_change();
DROP TABLE health.link_attempt;
ALTER TABLE health.patient_link DROP CONSTRAINT patient_link_eid_fields, DROP COLUMN nid_digest, DROP COLUMN authenticated_at, DROP COLUMN loa, DROP COLUMN method;
