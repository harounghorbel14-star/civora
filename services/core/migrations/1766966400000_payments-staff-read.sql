-- Up Migration
-- Phase 8, week 3 (P8-F1; docs/phase-8/01 §2.1, §2.4): institution staff read the payments of a case. SIMULATED provider
-- only (founder decision P8-DEC1 (a)).
--   - The API decides first: the cases module says where the case is held now (its institution and office), and Cedar
--     `payment:view` lets staff of that office, or its supervisors, see the case's payments (policies WP1, FWP1). The
--     office is checked against the case's office now, not the office recorded on the intent: a case can move office
--     after it was paid.
--   - The database checks again, without reading another module's tables (ADR-001): a member of staff (a tenant in the
--     request) sees only intents of their own institution, and only of the one case the API authorised in this
--     transaction (`app.payments_case`). A bug elsewhere in the module cannot list an institution's payments.
--   - Payers keep their own policy (migration 1766707200000): a citizen (no tenant in the request) sees only theirs.
-- Read only: staff change nothing here (refunds are week 4).

CREATE FUNCTION payments.authorised_case() RETURNS uuid LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT nullif(current_setting('app.payments_case', true), '')::uuid $$;
COMMENT ON FUNCTION payments.authorised_case() IS
  'The case whose payments the API authorised a member of staff to read in this transaction (Cedar payment:view), or null.';

CREATE POLICY intent_visible_to_staff ON payments.payment_intent FOR SELECT USING (
  payments.current_tenant() IS NOT NULL AND payments.current_person() IS NOT NULL
  AND tenant_id = payments.current_tenant() AND case_id = payments.authorised_case());
-- payment_event follows its intent (policy event_visible, migration 1766707200000).

GRANT EXECUTE ON FUNCTION payments.authorised_case() TO civora_core_app;

-- Down Migration
DROP POLICY intent_visible_to_staff ON payments.payment_intent;
DROP FUNCTION payments.authorised_case();
