-- Up Migration
-- Just-in-time provisioning under concurrency (found by the Phase 4 wallet journey, doc phase-4/09): the first page
-- after a new person's first sign-in can make several calls at once (the layout's /v1/me and the page's own call).
-- Each found no account and inserted a person; the second account insert then failed on the unique (realm, subject)
-- and the request answered 500. Now the loser of that race takes the winner's person: its own insert is undone with
-- the block's savepoint (no orphan person), and the function returns the one person behind the account.

CREATE OR REPLACE FUNCTION iam.ensure_person(p_realm text, p_subject text, p_tenant uuid, p_locale text) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, iam AS $$
DECLARE v_person uuid;
BEGIN
  SELECT a.person_id INTO v_person FROM iam.account a WHERE a.realm = p_realm AND a.subject = p_subject;
  IF v_person IS NULL THEN
    BEGIN
      INSERT INTO iam.person (preferred_locale) VALUES (coalesce(p_locale, 'ar-TN')) RETURNING id INTO v_person;
      INSERT INTO iam.account (person_id, realm, tenant_id, subject) VALUES (v_person, p_realm, p_tenant, p_subject);
    EXCEPTION WHEN unique_violation THEN
      -- Another session provisioned this account first (and has committed): use its person.
      SELECT a.person_id INTO v_person FROM iam.account a WHERE a.realm = p_realm AND a.subject = p_subject;
      IF v_person IS NULL THEN RAISE; END IF;
    END;
  END IF;
  IF p_realm = 'staff' THEN
    INSERT INTO iam.membership (person_id, org_unit_id, role, granted_by)
      SELECT v_person, i.org_unit_id, i.role, i.invited_by FROM iam.staff_invitation i
       WHERE i.subject = p_subject AND i.tenant_id = p_tenant AND i.accepted_at IS NULL AND i.expires_at > now()
    ON CONFLICT (person_id, org_unit_id) DO NOTHING;
    UPDATE iam.staff_invitation SET accepted_at = now()
     WHERE subject = p_subject AND tenant_id = p_tenant AND accepted_at IS NULL AND expires_at > now();
  END IF;
  RETURN v_person;
END $$;

-- Down Migration
CREATE OR REPLACE FUNCTION iam.ensure_person(p_realm text, p_subject text, p_tenant uuid, p_locale text) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, iam AS $$
DECLARE v_person uuid;
BEGIN
  SELECT a.person_id INTO v_person FROM iam.account a WHERE a.realm = p_realm AND a.subject = p_subject;
  IF v_person IS NULL THEN
    INSERT INTO iam.person (preferred_locale) VALUES (coalesce(p_locale, 'ar-TN')) RETURNING id INTO v_person;
    INSERT INTO iam.account (person_id, realm, tenant_id, subject) VALUES (v_person, p_realm, p_tenant, p_subject);
  END IF;
  IF p_realm = 'staff' THEN
    INSERT INTO iam.membership (person_id, org_unit_id, role, granted_by)
      SELECT v_person, i.org_unit_id, i.role, i.invited_by FROM iam.staff_invitation i
       WHERE i.subject = p_subject AND i.tenant_id = p_tenant AND i.accepted_at IS NULL AND i.expires_at > now()
    ON CONFLICT (person_id, org_unit_id) DO NOTHING;
    UPDATE iam.staff_invitation SET accepted_at = now()
     WHERE subject = p_subject AND tenant_id = p_tenant AND accepted_at IS NULL AND expires_at > now();
  END IF;
  RETURN v_person;
END $$;
