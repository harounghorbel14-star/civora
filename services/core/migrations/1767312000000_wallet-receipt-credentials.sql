-- Up Migration
-- Phase 8 week 4 (P8-F2; docs/phase-8/01 §2.5): a payment receipt as a credential in the citizen's wallet.
-- A credential type now says where its claims come from:
--   - 'demo': the demo source, derived from the person (Phase 4);
--   - 'payment-receipt': one receipt of the payments module, read through its public API (RECEIPT_CLAIMS) as the payer.
-- An offer for a receipt type names the receipt (subject_ref); the issued credential keeps it, so an issuer can tell
-- which receipt a credential was made from. The wallet schema holds no claim value of the receipt, only its id.
-- Synthetic data and a SIMULATED provider only (P8-DEC1); the receipt credential is a prototype (Q8-4).

ALTER TABLE wallet.credential_type
  ADD COLUMN claim_source text NOT NULL DEFAULT 'demo' CHECK (claim_source IN ('demo', 'payment-receipt'));
COMMENT ON COLUMN wallet.credential_type.claim_source IS
  'Where the claims come from: demo (synthetic, from the person) or payment-receipt (one receipt of the payments module, read as its payer).';

ALTER TABLE wallet.credential_offer ADD COLUMN subject_ref uuid;
COMMENT ON COLUMN wallet.credential_offer.subject_ref IS 'For a payment-receipt type: the receipt the offer is for. NULL for demo types.';

ALTER TABLE wallet.issued_credential ADD COLUMN subject_ref uuid;
COMMENT ON COLUMN wallet.issued_credential.subject_ref IS 'For a payment-receipt type: the receipt the credential was made from. NULL for demo types.';
CREATE INDEX issued_credential_subject_ref ON wallet.issued_credential (subject_ref) WHERE subject_ref IS NOT NULL;

-- Provisioning only (not granted to the application role): sets a type's claim source, and only before any offer of
-- the type exists (a credential's meaning must not change after it was offered).
CREATE FUNCTION wallet.set_claim_source(p_type uuid, p_source text) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, wallet AS $$
BEGIN
  IF EXISTS (SELECT FROM wallet.credential_offer o WHERE o.credential_type_id = p_type) THEN
    RAISE EXCEPTION 'the type was already offered' USING ERRCODE = '55000';
  END IF;
  UPDATE wallet.credential_type t SET claim_source = p_source WHERE t.id = p_type;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown credential type' USING ERRCODE = '23503'; END IF;
END $$;
REVOKE ALL ON FUNCTION wallet.set_claim_source(uuid, text) FROM PUBLIC;

-- An offer names its receipt exactly when the type's claims come from a receipt (22023 otherwise). Whether the person
-- may have that receipt is checked by the core, through the payments module, before the offer is made and again when
-- the credential is issued.
DROP FUNCTION wallet.create_offer(uuid, uuid, bytea, bytea, integer);
CREATE FUNCTION wallet.create_offer(p_type uuid, p_subject uuid, p_code_digest bytea, p_tx_digest bytea, p_ttl_seconds integer, p_subject_ref uuid,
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

DROP FUNCTION wallet.token_grant(bytea);
CREATE FUNCTION wallet.token_grant(p_token_digest bytea,
                                   OUT dpop_jkt text, OUT credential_type_id uuid, OUT issuer_id uuid, OUT subject_person_id uuid, OUT usable boolean,
                                   OUT subject_ref uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, wallet AS $$
  SELECT t.dpop_jkt, o.credential_type_id, ct.issuer_id, o.subject_person_id, (t.used_at IS NULL AND t.expires_at > now()), o.subject_ref
    FROM wallet.access_token t JOIN wallet.credential_offer o ON o.id = t.offer_id JOIN wallet.credential_type ct ON ct.id = o.credential_type_id
   WHERE t.digest = p_token_digest
$$;

-- As before, and the issued credential keeps the offer's receipt.
CREATE OR REPLACE FUNCTION wallet.issue_with_token(p_token_digest bytea, p_holder_jkt text, p_expires_at timestamptz,
                                                   OUT issued_credential_id uuid, OUT status_list_id bigint, OUT status_idx integer)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, wallet AS $$
DECLARE t wallet.access_token%ROWTYPE; o wallet.credential_offer%ROWTYPE; r record;
BEGIN
  SELECT * INTO t FROM wallet.access_token tk WHERE tk.digest = p_token_digest FOR UPDATE;
  IF NOT FOUND OR t.used_at IS NOT NULL OR t.expires_at <= now() THEN
    RAISE EXCEPTION 'access token not usable' USING ERRCODE = '28000';
  END IF;
  SELECT * INTO o FROM wallet.credential_offer co WHERE co.id = t.offer_id;
  UPDATE wallet.access_token tk SET used_at = now() WHERE tk.digest = t.digest;
  SELECT * INTO r FROM wallet.record_issuance(o.credential_type_id, o.subject_person_id, p_holder_jkt, p_expires_at, 'issuer-system:oid4vci');
  IF o.subject_ref IS NOT NULL THEN
    UPDATE wallet.issued_credential ic SET subject_ref = o.subject_ref WHERE ic.id = r.issued_credential_id;
  END IF;
  issued_credential_id := r.issued_credential_id;
  status_list_id := r.status_list_id;
  status_idx := r.status_idx;
END $$;

REVOKE ALL ON FUNCTION wallet.create_offer(uuid, uuid, bytea, bytea, integer, uuid), wallet.token_grant(bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wallet.create_offer(uuid, uuid, bytea, bytea, integer, uuid), wallet.token_grant(bytea) TO civora_core_app;

-- Down Migration
-- Refused once a receipt type exists: its offers and credentials name receipts, which the old functions cannot carry.
DO $$
BEGIN
  IF EXISTS (SELECT FROM wallet.credential_type WHERE claim_source <> 'demo') THEN
    RAISE EXCEPTION 'receipt credential types exist: remove them before going back' USING ERRCODE = '55000';
  END IF;
END $$;
CREATE OR REPLACE FUNCTION wallet.issue_with_token(p_token_digest bytea, p_holder_jkt text, p_expires_at timestamptz,
                                                   OUT issued_credential_id uuid, OUT status_list_id bigint, OUT status_idx integer)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, wallet AS $$
DECLARE t wallet.access_token%ROWTYPE; o wallet.credential_offer%ROWTYPE; r record;
BEGIN
  SELECT * INTO t FROM wallet.access_token tk WHERE tk.digest = p_token_digest FOR UPDATE;
  IF NOT FOUND OR t.used_at IS NOT NULL OR t.expires_at <= now() THEN
    RAISE EXCEPTION 'access token not usable' USING ERRCODE = '28000';
  END IF;
  SELECT * INTO o FROM wallet.credential_offer co WHERE co.id = t.offer_id;
  UPDATE wallet.access_token tk SET used_at = now() WHERE tk.digest = t.digest;
  SELECT * INTO r FROM wallet.record_issuance(o.credential_type_id, o.subject_person_id, p_holder_jkt, p_expires_at, 'issuer-system:oid4vci');
  issued_credential_id := r.issued_credential_id;
  status_list_id := r.status_list_id;
  status_idx := r.status_idx;
END $$;
DROP FUNCTION wallet.token_grant(bytea);
CREATE FUNCTION wallet.token_grant(p_token_digest bytea,
                                   OUT dpop_jkt text, OUT credential_type_id uuid, OUT issuer_id uuid, OUT subject_person_id uuid, OUT usable boolean)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, wallet AS $$
  SELECT t.dpop_jkt, o.credential_type_id, ct.issuer_id, o.subject_person_id, (t.used_at IS NULL AND t.expires_at > now())
    FROM wallet.access_token t JOIN wallet.credential_offer o ON o.id = t.offer_id JOIN wallet.credential_type ct ON ct.id = o.credential_type_id
   WHERE t.digest = p_token_digest
$$;
DROP FUNCTION wallet.create_offer(uuid, uuid, bytea, bytea, integer, uuid);
CREATE FUNCTION wallet.create_offer(p_type uuid, p_subject uuid, p_code_digest bytea, p_tx_digest bytea, p_ttl_seconds integer,
                                    OUT offer_id uuid, OUT expires_at timestamptz)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, wallet AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM wallet.credential_type t JOIN wallet.issuer i ON i.id = t.issuer_id WHERE t.id = p_type AND i.status = 'active') THEN
    RAISE EXCEPTION 'no active issuer for this type' USING ERRCODE = '55000';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('wallet.offer:' || p_subject::text, 0));
  IF (SELECT count(*) FROM wallet.credential_offer o WHERE o.subject_person_id = p_subject AND o.redeemed_at IS NULL AND o.expires_at > now()) >= 5 THEN
    RAISE EXCEPTION 'too many open offers' USING ERRCODE = '54000';
  END IF;
  INSERT INTO wallet.credential_offer (credential_type_id, subject_person_id, code_digest, tx_code_digest, expires_at)
  VALUES (p_type, p_subject, p_code_digest, p_tx_digest, now() + make_interval(secs => least(greatest(p_ttl_seconds, 60), 1800)))
  RETURNING id, credential_offer.expires_at INTO offer_id, expires_at;
END $$;
REVOKE ALL ON FUNCTION wallet.create_offer(uuid, uuid, bytea, bytea, integer), wallet.token_grant(bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wallet.create_offer(uuid, uuid, bytea, bytea, integer), wallet.token_grant(bytea) TO civora_core_app;
DROP FUNCTION wallet.set_claim_source(uuid, text);
DROP INDEX wallet.issued_credential_subject_ref;
ALTER TABLE wallet.issued_credential DROP COLUMN subject_ref;
ALTER TABLE wallet.credential_offer DROP COLUMN subject_ref;
ALTER TABLE wallet.credential_type DROP COLUMN claim_source;
