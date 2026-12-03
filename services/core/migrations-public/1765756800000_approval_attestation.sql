-- Up Migration
-- Phase 5 (P5-D2, P5-SEC1; doc phase-5/12): no procedure is approved, and so none is published, without a human review
-- AND a legal verification. The approver, who is never the author (four-eyes), now attests in writing that they
-- checked each part against its cited sources, that the legal basis is in force (not repealed or amended since the
-- source was read), and that they confirmed the findings the content QA leaves to people (doc 05 §2). The attestation
-- is kept with the approval in the append-only editorial log, and the database itself refuses an approval without it:
-- the old five-argument function is dropped, so no code path can approve around it.

ALTER TABLE catalogue.editorial_review ADD COLUMN attestation jsonb
  CHECK (attestation IS NULL OR (decision = 'approved' AND jsonb_typeof(attestation) = 'object'));
COMMENT ON COLUMN catalogue.editorial_review.attestation IS
  'For an approval: what the approver attests (sources checked, legal basis in force, review findings confirmed) and their note on what they verified.';

-- What an approval must carry: the three checks, each true, and a note of 10 to 2000 characters saying what was verified.
CREATE FUNCTION catalogue.valid_attestation(a jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT a IS NOT NULL AND jsonb_typeof(a) = 'object'
     AND a -> 'sources_checked' = 'true'::jsonb
     AND a -> 'legal_basis_in_force' = 'true'::jsonb
     AND a -> 'review_findings_confirmed' = 'true'::jsonb
     AND jsonb_typeof(a -> 'note') = 'string'
     AND length(btrim(a ->> 'note')) BETWEEN 10 AND 2000
     AND (SELECT count(*) FROM jsonb_object_keys(a)) = 4
$$;

DROP FUNCTION catalogue.approve(uuid, integer, uuid, bytea, text);
CREATE FUNCTION catalogue.approve(p_service uuid, p_version integer, p_actor uuid, p_digest bytea, p_signature text, p_attestation jsonb) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, catalogue AS $$
DECLARE v catalogue.service_version%ROWTYPE;
BEGIN
  IF NOT catalogue.valid_attestation(p_attestation) THEN
    RAISE EXCEPTION 'approval needs the approver''s attestation: sources checked, legal basis in force, review findings confirmed, and a note' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v FROM catalogue.service_version sv WHERE sv.service_id = p_service AND sv.version = p_version FOR UPDATE;
  IF NOT FOUND OR v.state <> 'in-review' THEN RAISE EXCEPTION 'only a version in review can be approved' USING ERRCODE = '55000'; END IF;
  IF v.author = p_actor THEN RAISE EXCEPTION 'four-eyes: the author cannot approve their own version' USING ERRCODE = '42501'; END IF;
  IF p_digest <> sha256(convert_to(catalogue.canonical_content(p_service, p_version)::text, 'UTF8')) THEN
    RAISE EXCEPTION 'the signed digest is not the digest of this version' USING ERRCODE = '22023';
  END IF;
  UPDATE catalogue.service_version sv SET state = 'approved', approved_by = p_actor, approved_at = now(), content_digest = p_digest, signature = p_signature
   WHERE sv.service_id = p_service AND sv.version = p_version;
  INSERT INTO catalogue.editorial_review (service_id, version, reviewer, decision, attestation)
    VALUES (p_service, p_version, p_actor, 'approved', jsonb_build_object(
      'sources_checked', true, 'legal_basis_in_force', true, 'review_findings_confirmed', true, 'note', btrim(p_attestation ->> 'note')));
END $$;

-- The editorial record shows the attestation with the approval.
CREATE OR REPLACE FUNCTION catalogue.editorial_audit(p_limit integer)
  RETURNS TABLE (at timestamptz, actor uuid, action text, target text, detail jsonb)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, catalogue AS $$
  SELECT * FROM (
    SELECT e.at, e.actor, e.action, e.target, e.detail FROM catalogue.editorial_event e
    UNION ALL
    SELECT r.at, r.reviewer, 'version-' || r.decision, r.service_id::text || '/' || r.version,
           CASE WHEN r.attestation IS NOT NULL THEN jsonb_build_object('attestation', r.attestation)
                WHEN r.comment IS NOT NULL THEN jsonb_build_object('comment', r.comment) END
      FROM catalogue.editorial_review r
  ) x ORDER BY x.at DESC
  LIMIT least(greatest(coalesce(p_limit, 200), 1), 1000)
$$;

REVOKE ALL ON FUNCTION catalogue.approve(uuid, integer, uuid, bytea, text, jsonb), catalogue.valid_attestation(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalogue.approve(uuid, integer, uuid, bytea, text, jsonb) TO civora_core_app;

-- Down Migration
CREATE OR REPLACE FUNCTION catalogue.editorial_audit(p_limit integer)
  RETURNS TABLE (at timestamptz, actor uuid, action text, target text, detail jsonb)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, catalogue AS $$
  SELECT * FROM (
    SELECT e.at, e.actor, e.action, e.target, e.detail FROM catalogue.editorial_event e
    UNION ALL
    SELECT r.at, r.reviewer, 'version-' || r.decision, r.service_id::text || '/' || r.version, CASE WHEN r.comment IS NULL THEN NULL ELSE jsonb_build_object('comment', r.comment) END
      FROM catalogue.editorial_review r
  ) x ORDER BY x.at DESC
  LIMIT least(greatest(coalesce(p_limit, 200), 1), 1000)
$$;
DROP FUNCTION catalogue.approve(uuid, integer, uuid, bytea, text, jsonb);
CREATE FUNCTION catalogue.approve(p_service uuid, p_version integer, p_actor uuid, p_digest bytea, p_signature text) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, catalogue AS $$
DECLARE v catalogue.service_version%ROWTYPE;
BEGIN
  SELECT * INTO v FROM catalogue.service_version sv WHERE sv.service_id = p_service AND sv.version = p_version FOR UPDATE;
  IF NOT FOUND OR v.state <> 'in-review' THEN RAISE EXCEPTION 'only a version in review can be approved' USING ERRCODE = '55000'; END IF;
  IF v.author = p_actor THEN RAISE EXCEPTION 'four-eyes: the author cannot approve their own version' USING ERRCODE = '42501'; END IF;
  IF p_digest <> sha256(convert_to(catalogue.canonical_content(p_service, p_version)::text, 'UTF8')) THEN
    RAISE EXCEPTION 'the signed digest is not the digest of this version' USING ERRCODE = '22023';
  END IF;
  UPDATE catalogue.service_version sv SET state = 'approved', approved_by = p_actor, approved_at = now(), content_digest = p_digest, signature = p_signature
   WHERE sv.service_id = p_service AND sv.version = p_version;
  INSERT INTO catalogue.editorial_review (service_id, version, reviewer, decision) VALUES (p_service, p_version, p_actor, 'approved');
END $$;
REVOKE ALL ON FUNCTION catalogue.approve(uuid, integer, uuid, bytea, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalogue.approve(uuid, integer, uuid, bytea, text) TO civora_core_app;
DROP FUNCTION catalogue.valid_attestation(jsonb);
ALTER TABLE catalogue.editorial_review DROP COLUMN attestation;
