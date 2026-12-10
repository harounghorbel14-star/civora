-- Up Migration
-- Findings S7-3 and PR-6 (docs/phase-7/07 and 06; record 08).
--
-- 1. The patient code is kept only as a keyed hash: HMAC-SHA-256 with the health code key, which stays in the health
--    key service (the health OpenBao's Transit engine). The code is shown to the patient once and is never stored in
--    clear, so reading this database no longer gives a working code.
--    Existing rows are synthetic dev and test data only (decision P7-DEC1). Their codes cannot be hashed here (the key
--    never leaves the key service), so each gets the hash of a random value that is no code: the consent stays listed,
--    revocable and in the log, and the clinic can no longer use its old code.
ALTER TABLE health.access_grant ADD COLUMN patient_code_hash text;
UPDATE health.access_grant SET patient_code_hash = encode(sha256(convert_to(gen_random_uuid()::text, 'UTF8')), 'hex');
ALTER TABLE health.access_grant
  ALTER COLUMN patient_code_hash SET NOT NULL,
  ADD CONSTRAINT access_grant_patient_code_hash_key UNIQUE (patient_code_hash),
  ADD CONSTRAINT access_grant_patient_code_hash_check CHECK (patient_code_hash ~ '^[0-9a-f]{64}$');
ALTER TABLE health.access_grant DROP COLUMN patient_code;

CREATE OR REPLACE FUNCTION health.grant_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'access_grant rows are never deleted' USING ERRCODE = '55000'; END IF;
  IF (NEW.id, NEW.source_patient_id, NEW.practitioner_id, NEW.purpose, NEW.resource_types, NEW.valid_from, NEW.valid_until, NEW.patient_code_hash, NEW.receipt, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.source_patient_id, OLD.practitioner_id, OLD.purpose, OLD.resource_types, OLD.valid_from, OLD.valid_until, OLD.patient_code_hash, OLD.receipt, OLD.created_at)
     OR (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at)
     OR (OLD.fhir_consent_id IS NOT NULL AND NEW.fhir_consent_id IS DISTINCT FROM OLD.fhir_consent_id)
     OR (OLD.fhir_inactive_at IS NOT NULL AND NEW.fhir_inactive_at IS DISTINCT FROM OLD.fhir_inactive_at)
     OR (NEW.fhir_inactive_at IS NOT NULL AND NEW.revoked_at IS NULL) THEN
    RAISE EXCEPTION 'a consent is only revoked, once' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END $$;

-- 2. Sealed fields from the key service are a Transit ciphertext (version byte 2, then `vault:v<n>:` and base64), about
--    a third longer than the local format: 1000 characters of Arabic text need about 4 kB. The limit rises to 8 kB.
ALTER TABLE health.break_glass_event
  DROP CONSTRAINT break_glass_event_justification_check,
  ADD CONSTRAINT break_glass_event_justification_check CHECK (length(justification) BETWEEN 29 AND 8192),
  DROP CONSTRAINT break_glass_event_review_note_check,
  ADD CONSTRAINT break_glass_event_review_note_check CHECK (length(review_note) <= 8192);

-- Down Migration
ALTER TABLE health.break_glass_event
  DROP CONSTRAINT break_glass_event_justification_check,
  ADD CONSTRAINT break_glass_event_justification_check CHECK (length(justification) BETWEEN 29 AND 4096),
  DROP CONSTRAINT break_glass_event_review_note_check,
  ADD CONSTRAINT break_glass_event_review_note_check CHECK (length(review_note) <= 4096);
-- The codes cannot be recovered from their hashes: every existing consent gets a new code that nobody was given.
ALTER TABLE health.access_grant ADD COLUMN patient_code text;
UPDATE health.access_grant SET patient_code = translate(upper(substr(md5(id::text || clock_timestamp()::text), 1, 10)), '01', 'QR');
ALTER TABLE health.access_grant
  ALTER COLUMN patient_code SET NOT NULL,
  ADD CONSTRAINT access_grant_patient_code_key UNIQUE (patient_code),
  ADD CONSTRAINT access_grant_patient_code_check CHECK (patient_code ~ '^[A-HJ-NP-Z2-9]{10}$');
ALTER TABLE health.access_grant DROP COLUMN patient_code_hash;
CREATE OR REPLACE FUNCTION health.grant_change() RETURNS trigger LANGUAGE plpgsql AS $$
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
