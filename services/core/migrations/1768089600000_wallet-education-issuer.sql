-- Up Migration
-- Phase 9 week 5 (P9-A2, P9-DB2, P9-SEC2; docs/phase-9/08): education issuers. A SIMULATED university only: no real
-- university is connected (E-01 NOT STARTED) and who accredits universities is open (Q9-2), so a profile must say it is
-- simulated and can carry no accreditation reference; a later migration, after those answers, is the only way to change
-- that. Synthetic data only (ADR-025).
--
-- 1. wallet.issuer.kind accepts 'education' besides 'demo'.
-- 2. wallet.issuer_profile (P9-DB2): the sector, the institution (iam tenant) whose staff act for the issuer, the key
--    ceremony's facts (date, token serial, number of witnesses, key thumbprint checked against the registered key),
--    and the PROPOSED issuance rules (Q9-3): a batch approved by a second person, at most N rows a batch. No person.
-- 3. wallet.register_education_issuer(): provisioning only (not granted to the application), from the ceremony record
--    (Phase 4 doc 02, step 7). wallet.register_diploma_type(): the diploma credential type (PROPOSED claims, PV-23).
-- 4. Issuer authentication (P9-SEC2): the cell's credential officers (Phase 4, role credential-officer) keep their
--    powers over the cell's own demo issuers only; a university's credentials are changed by its own staff (week 6).

DO $$
DECLARE c text;
BEGIN
  SELECT conname INTO c FROM pg_constraint
   WHERE conrelid = 'wallet.issuer'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%kind%';
  IF c IS NULL THEN RAISE EXCEPTION 'the issuer kind check was not found'; END IF;
  EXECUTE format('ALTER TABLE wallet.issuer DROP CONSTRAINT %I', c);
END $$;
ALTER TABLE wallet.issuer ADD CONSTRAINT issuer_kind CHECK (kind IN ('demo', 'education'));

DO $$
DECLARE c text;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint
            WHERE conrelid = 'wallet.credential_type'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%claim_source%' LOOP
    EXECUTE format('ALTER TABLE wallet.credential_type DROP CONSTRAINT %I', c);
  END LOOP;
END $$;
-- 'issuer-batch': the claims come from the issuer's own batch (week 6), never from the person or another module.
ALTER TABLE wallet.credential_type ADD CONSTRAINT credential_type_claim_source CHECK (claim_source IN ('demo', 'payment-receipt', 'issuer-batch'));

-- RFC 7638 thumbprint of a P-256 public JWK (the members crv, kty, x, y in that order, no spaces), base64url.
CREATE FUNCTION wallet.jwk_thumbprint(p_jwk jsonb) RETURNS text
  LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog AS $$
  SELECT rtrim(translate(encode(sha256(convert_to(
           format('{"crv":"%s","kty":"%s","x":"%s","y":"%s"}', p_jwk->>'crv', p_jwk->>'kty', p_jwk->>'x', p_jwk->>'y'), 'UTF8')), 'base64'), '+/', '-_'), '=')
$$;

CREATE TABLE wallet.issuer_profile (
  issuer_id           uuid PRIMARY KEY REFERENCES wallet.issuer(id),
  sector              text NOT NULL CHECK (sector = 'education'),
  -- The institution whose staff issue and revoke for this issuer (an iam tenant; no foreign key across modules).
  tenant_id           uuid NOT NULL UNIQUE,
  -- Only a SIMULATED university until E-01 and Q9-2 are answered.
  simulated           boolean NOT NULL CONSTRAINT issuer_profile_simulated_only CHECK (simulated),
  -- Q9-2 (who accredits private universities) is open: no reference can be recorded yet.
  accreditation_ref   text CONSTRAINT issuer_profile_no_accreditation_yet CHECK (accreditation_ref IS NULL),
  ceremony_at         timestamptz NOT NULL,
  ceremony_token_serial text NOT NULL CHECK (ceremony_token_serial ~ '^[A-Za-z0-9 ._-]{1,64}$'),
  ceremony_witnesses  smallint NOT NULL CHECK (ceremony_witnesses BETWEEN 1 AND 20),
  key_thumbprint      text NOT NULL UNIQUE CHECK (key_thumbprint ~ '^[A-Za-z0-9_-]{43}$'),
  -- PROPOSED (PV-21, Q9-3): a batch is approved by a second member of the university's staff before anything is signed.
  batch_approval      text NOT NULL DEFAULT 'second-person' CHECK (batch_approval IN ('second-person')),
  -- PROPOSED (PV-22, Q9-3): rows per batch.
  max_batch_rows      integer NOT NULL DEFAULT 2000 CHECK (max_batch_rows BETWEEN 1 AND 2000),  -- PV-22; 2,000 rows of about 250 bytes fit the 1 MiB body limit of the gateway (ADR-030)
  created_at          timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE wallet.issuer_profile IS
  'P9-DB2. Education issuer profiles: sector, the institution whose staff act, key ceremony facts (no names), PROPOSED issuance rules. SIMULATED only (E-01, Q9-2). No personal data (published, T3).';

-- The thumbprint recorded is the registered key's: checked on every write.
CREATE FUNCTION wallet.issuer_profile_check() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, wallet AS $$
DECLARE i wallet.issuer%ROWTYPE;
BEGIN
  SELECT * INTO i FROM wallet.issuer WHERE id = NEW.issuer_id;
  IF i.kind <> 'education' THEN RAISE EXCEPTION 'an issuer profile is for an education issuer' USING ERRCODE = '23514'; END IF;
  IF wallet.jwk_thumbprint(i.public_jwk) <> NEW.key_thumbprint THEN
    RAISE EXCEPTION 'the ceremony''s thumbprint is not the registered key''s' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER issuer_profile_check BEFORE INSERT OR UPDATE ON wallet.issuer_profile FOR EACH ROW EXECUTE FUNCTION wallet.issuer_profile_check();

ALTER TABLE wallet.issuer_profile ENABLE ROW LEVEL SECURITY;
CREATE POLICY issuer_profile_published ON wallet.issuer_profile FOR SELECT USING (true);

-- Provisioning (Phase 4 doc 02, step 7), from the ceremony record exactly as the ceremony script wrote it. Refuses a
-- record that is not a key generation, whose test signature was not verified, with no witness, whose thumbprint is not
-- its key's, or whose key is not P-256. The witnesses' and the operator's names stay in the record (kept with the
-- cell's configuration history), not in the database.
CREATE FUNCTION wallet.register_education_issuer(p_slug text, p_issuer_url text, p_display jsonb, p_tenant uuid, p_record jsonb) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, wallet AS $$
DECLARE
  jwk jsonb := p_record->'public_jwk';
  r uuid;
BEGIN
  IF p_record->>'ceremony' IS DISTINCT FROM 'issuer-key-generation' THEN RAISE EXCEPTION 'not a key ceremony record' USING ERRCODE = '22023'; END IF;
  IF coalesce(p_record->>'test_signature', '') NOT LIKE 'verified%' THEN RAISE EXCEPTION 'the ceremony''s test signature was not verified' USING ERRCODE = '22023'; END IF;
  IF jsonb_typeof(p_record->'witnesses') IS DISTINCT FROM 'array' OR jsonb_array_length(p_record->'witnesses') < 1 THEN
    RAISE EXCEPTION 'a ceremony needs at least one witness' USING ERRCODE = '22023';
  END IF;
  IF jwk->>'kty' IS DISTINCT FROM 'EC' OR jwk->>'crv' IS DISTINCT FROM 'P-256' THEN RAISE EXCEPTION 'not a P-256 key' USING ERRCODE = '22023'; END IF;
  IF wallet.jwk_thumbprint(jwk) IS DISTINCT FROM p_record->>'jwk_thumbprint_sha256' THEN
    RAISE EXCEPTION 'the record''s thumbprint is not its key''s' USING ERRCODE = '22023';
  END IF;
  IF p_tenant IS NULL THEN RAISE EXCEPTION 'the institution is required' USING ERRCODE = '22023'; END IF;
  INSERT INTO wallet.issuer (slug, issuer_url, display, kind, kid, public_jwk, hsm_token_label, hsm_key_id)
  VALUES (p_slug, p_issuer_url, p_display, 'education', p_record->'key'->>'kid',
          jsonb_build_object('kty', jwk->>'kty', 'crv', jwk->>'crv', 'x', jwk->>'x', 'y', jwk->>'y'),
          p_record->'token'->>'label', lower(p_record->'key'->>'id'))
  RETURNING id INTO r;
  INSERT INTO wallet.issuer_profile (issuer_id, sector, tenant_id, simulated, ceremony_at, ceremony_token_serial, ceremony_witnesses, key_thumbprint)
  VALUES (r, 'education', p_tenant, true, (p_record->>'at')::timestamptz, coalesce(nullif(p_record->'token'->>'serial', ''), 'unknown'),
          jsonb_array_length(p_record->'witnesses'), p_record->>'jwk_thumbprint_sha256');
  RETURN r;
END $$;

-- The diploma (PROPOSED claims, PV-23; Q9-2 decides a real diploma's wording): every claim may be disclosed one by one.
-- Valid 3650 days (PROPOSED, PV-24: the type's validity is capped at 3660 days in Phase 4; a diploma is re-issued
-- before then; Q9-6 "lasting verifiability"); 2-bit status (valid, revoked, suspended); claims from the issuer's batch.
CREATE FUNCTION wallet.register_diploma_type(p_issuer uuid) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, wallet AS $$
DECLARE
  claims text[] := ARRAY['given_name', 'family_name', 'birth_date', 'degree_level', 'degree_title', 'field_of_study', 'award_date', 'diploma_number', 'honours'];
  r uuid;
BEGIN
  IF NOT EXISTS (SELECT FROM wallet.issuer i JOIN wallet.issuer_profile p ON p.issuer_id = i.id WHERE i.id = p_issuer AND i.kind = 'education') THEN
    RAISE EXCEPTION 'a diploma is issued by an education issuer with a profile' USING ERRCODE = '22023';
  END IF;
  INSERT INTO wallet.credential_type (issuer_id, vct, display, claims, selectively_disclosable, validity_days, renewal_service_slug, reminder_days, claim_source)
  VALUES (p_issuer, 'urn:civora:tn:synthetic:diploma:1',
          jsonb_build_object('ar', 'شهادة جامعية (اصطناعية)', 'fr', 'Diplôme universitaire (synthétique)', 'en', 'University diploma (synthetic)'),
          claims, claims, 3650, NULL, '{90,30}', 'issuer-batch')
  RETURNING id INTO r;
  RETURN r;
END $$;

REVOKE ALL ON FUNCTION wallet.register_education_issuer(text, text, jsonb, uuid, jsonb), wallet.register_diploma_type(uuid) FROM PUBLIC;
GRANT SELECT ON wallet.issuer_profile TO civora_core_app;
GRANT EXECUTE ON FUNCTION wallet.jwk_thumbprint(jsonb) TO civora_core_app;

-- A type whose claims come from the issuer's batch is never offered on a person's own request (Phase 4's flow, where
-- the claims would come from elsewhere): its offers are made by the batch (week 6).
CREATE OR REPLACE FUNCTION wallet.create_offer(p_type uuid, p_subject uuid, p_code_digest bytea, p_tx_digest bytea, p_ttl_seconds integer, p_subject_ref uuid,
                                    OUT offer_id uuid, OUT expires_at timestamptz)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, wallet AS $$
DECLARE v_source text;
BEGIN
  SELECT t.claim_source INTO v_source
    FROM wallet.credential_type t JOIN wallet.issuer i ON i.id = t.issuer_id WHERE t.id = p_type AND i.status = 'active';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no active issuer for this type' USING ERRCODE = '55000';
  END IF;
  IF v_source = 'issuer-batch' THEN
    RAISE EXCEPTION 'this type is issued by its issuer in a batch, not on request' USING ERRCODE = '22023';
  END IF;
  IF (v_source = 'payment-receipt') <> (p_subject_ref IS NOT NULL) THEN
    RAISE EXCEPTION 'a receipt is named exactly for a receipt type' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('wallet.offer:' || p_subject::text, 0));
  IF (SELECT count(*) FROM wallet.credential_offer o WHERE o.subject_person_id = p_subject AND o.redeemed_at IS NULL AND o.expires_at > now()) >= 5 THEN
    RAISE EXCEPTION 'too many open offers' USING ERRCODE = '54000';
  END IF;
  INSERT INTO wallet.credential_offer (credential_type_id, subject_person_id, code_digest, tx_code_digest, expires_at, subject_ref)
  VALUES (p_type, p_subject, p_code_digest, p_tx_digest, now() + make_interval(secs => least(greatest(p_ttl_seconds, 60), 1800)), p_subject_ref)
  RETURNING id, credential_offer.expires_at INTO offer_id, expires_at;
END $$;

-- Issuer authentication (P9-SEC2): the cell's credential officers see and change the cell's own (demo) issuers'
-- credentials only. A university's credentials answer "unknown" to them, exactly as a credential that does not exist.
CREATE OR REPLACE FUNCTION wallet.issued_credential_view(p_issued uuid)
  RETURNS TABLE (id uuid, vct text, issuer text, status text, status_reason text, issued_at timestamptz, expires_at timestamptz,
                 status_changed_at timestamptz, history jsonb)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, wallet AS $$
  SELECT ic.id, ct.vct, i.slug, ic.status, ic.status_reason, ic.issued_at, ic.expires_at, ic.status_changed_at,
         coalesce((SELECT jsonb_agg(jsonb_build_object('action', e.action, 'reason', e.reason, 'by', split_part(e.actor, ':', 1), 'at', e.at) ORDER BY e.at)
                     FROM wallet.issued_credential_event e WHERE e.issued_credential_id = ic.id), '[]'::jsonb)
    FROM wallet.issued_credential ic
    JOIN wallet.credential_type ct ON ct.id = ic.credential_type_id
    JOIN wallet.issuer i ON i.id = ic.issuer_id
   WHERE ic.id = p_issued AND i.kind = 'demo'
$$;

CREATE OR REPLACE FUNCTION wallet.officer_set_status(p_issued uuid, p_status text, p_reason text, p_officer uuid) RETURNS bigint
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, wallet AS $$
BEGIN
  IF p_officer IS NULL THEN RAISE EXCEPTION 'the officer is required' USING ERRCODE = '42501'; END IF;
  IF NOT ((p_status = 'suspended' AND p_reason IN ('under-review', 'lost-device', 'data-changed'))
       OR (p_status = 'valid' AND p_reason = 'review-cleared')
       OR (p_status = 'revoked' AND p_reason IN ('holder-request', 'lost-device', 'data-changed', 'issued-in-error'))) THEN
    RAISE EXCEPTION 'this reason does not fit this action' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT FROM wallet.issued_credential ic JOIN wallet.issuer i ON i.id = ic.issuer_id WHERE ic.id = p_issued AND i.kind = 'demo') THEN
    RAISE EXCEPTION 'unknown credential' USING ERRCODE = '23503';
  END IF;
  RETURN wallet.set_credential_status(p_issued, p_status, p_reason, 'staff:' || p_officer::text);
END $$;

-- Down Migration
DO $$
BEGIN
  IF EXISTS (SELECT FROM wallet.issuer WHERE kind = 'education') THEN
    RAISE EXCEPTION 'education issuers exist: going below this migration would lose them (remove them first)';
  END IF;
END $$;
CREATE OR REPLACE FUNCTION wallet.officer_set_status(p_issued uuid, p_status text, p_reason text, p_officer uuid) RETURNS bigint
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, wallet AS $$
BEGIN
  IF p_officer IS NULL THEN RAISE EXCEPTION 'the officer is required' USING ERRCODE = '42501'; END IF;
  IF NOT ((p_status = 'suspended' AND p_reason IN ('under-review', 'lost-device', 'data-changed'))
       OR (p_status = 'valid' AND p_reason = 'review-cleared')
       OR (p_status = 'revoked' AND p_reason IN ('holder-request', 'lost-device', 'data-changed', 'issued-in-error'))) THEN
    RAISE EXCEPTION 'this reason does not fit this action' USING ERRCODE = '22023';
  END IF;
  RETURN wallet.set_credential_status(p_issued, p_status, p_reason, 'staff:' || p_officer::text);
END $$;
CREATE OR REPLACE FUNCTION wallet.issued_credential_view(p_issued uuid)
  RETURNS TABLE (id uuid, vct text, issuer text, status text, status_reason text, issued_at timestamptz, expires_at timestamptz,
                 status_changed_at timestamptz, history jsonb)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, wallet AS $$
  SELECT ic.id, ct.vct, i.slug, ic.status, ic.status_reason, ic.issued_at, ic.expires_at, ic.status_changed_at,
         coalesce((SELECT jsonb_agg(jsonb_build_object('action', e.action, 'reason', e.reason, 'by', split_part(e.actor, ':', 1), 'at', e.at) ORDER BY e.at)
                     FROM wallet.issued_credential_event e WHERE e.issued_credential_id = ic.id), '[]'::jsonb)
    FROM wallet.issued_credential ic
    JOIN wallet.credential_type ct ON ct.id = ic.credential_type_id
    JOIN wallet.issuer i ON i.id = ic.issuer_id
   WHERE ic.id = p_issued
$$;
CREATE OR REPLACE FUNCTION wallet.create_offer(p_type uuid, p_subject uuid, p_code_digest bytea, p_tx_digest bytea, p_ttl_seconds integer, p_subject_ref uuid,
                                    OUT offer_id uuid, OUT expires_at timestamptz)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, wallet AS $$
DECLARE v_source text;
BEGIN
  SELECT t.claim_source INTO v_source
    FROM wallet.credential_type t JOIN wallet.issuer i ON i.id = t.issuer_id WHERE t.id = p_type AND i.status = 'active';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no active issuer for this type' USING ERRCODE = '55000';
  END IF;
  IF (v_source = 'payment-receipt') <> (p_subject_ref IS NOT NULL) THEN
    RAISE EXCEPTION 'a receipt is named exactly for a receipt type' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('wallet.offer:' || p_subject::text, 0));
  IF (SELECT count(*) FROM wallet.credential_offer o WHERE o.subject_person_id = p_subject AND o.redeemed_at IS NULL AND o.expires_at > now()) >= 5 THEN
    RAISE EXCEPTION 'too many open offers' USING ERRCODE = '54000';
  END IF;
  INSERT INTO wallet.credential_offer (credential_type_id, subject_person_id, code_digest, tx_code_digest, expires_at, subject_ref)
  VALUES (p_type, p_subject, p_code_digest, p_tx_digest, now() + make_interval(secs => least(greatest(p_ttl_seconds, 60), 1800)), p_subject_ref)
  RETURNING id, credential_offer.expires_at INTO offer_id, expires_at;
END $$;
DROP FUNCTION wallet.register_diploma_type(uuid);
DROP FUNCTION wallet.register_education_issuer(text, text, jsonb, uuid, jsonb);
DROP TABLE wallet.issuer_profile;
DROP FUNCTION wallet.issuer_profile_check();
DROP FUNCTION wallet.jwk_thumbprint(jsonb);
ALTER TABLE wallet.credential_type DROP CONSTRAINT credential_type_claim_source;
ALTER TABLE wallet.credential_type ADD CONSTRAINT credential_type_claim_source_check CHECK (claim_source IN ('demo', 'payment-receipt'));
ALTER TABLE wallet.issuer DROP CONSTRAINT issuer_kind;
ALTER TABLE wallet.issuer ADD CONSTRAINT issuer_kind_check CHECK (kind IN ('demo'));
