-- Up Migration
-- Phase 8, week 3 fix (docs/phase-8/01 §4.2): the SIMULATED provider's page on this machine. Found by the nightly
-- Chromium journey (part workspace), where the core serves the simulated page at http://127.0.0.1:<port>/sim-psp: the
-- intent's page address had to be https, so recording it failed and the citizen was told the payment was refused.
--   - A page address is https, as before, for every mode.
--   - In simulated mode only (founder decision P8-DEC1 (a)), it may also be plain http to this machine (localhost or
--     127.0.0.1), for development and tests. Sandbox and production stay https only, and no other http address is
--     taken in any mode.
-- The web app sends a citizen only to the provider origins it is configured with (PAYMENT_PAGE_ORIGINS, which takes
-- http to this machine in dev and test only), and the core takes PAYMENTS_SIM_PAGE_URL only in simulated mode.

ALTER TABLE payments.payment_intent DROP CONSTRAINT payment_intent_redirect_url_check,
  ADD CONSTRAINT payment_intent_redirect_url_check CHECK (length(redirect_url) <= 1000 AND (redirect_url ~ '^https://'
    OR (mode = 'simulated' AND redirect_url ~ '^http://(localhost|127\.0\.0\.1)(:[0-9]{1,5})?/')));

-- Down Migration
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM payments.payment_intent WHERE redirect_url !~ '^https://') THEN
    RAISE EXCEPTION 'simulated payments with a local page address exist; going below this migration would refuse them' USING ERRCODE = '55000';
  END IF;
END $$;
ALTER TABLE payments.payment_intent DROP CONSTRAINT payment_intent_redirect_url_check,
  ADD CONSTRAINT payment_intent_redirect_url_check CHECK (length(redirect_url) <= 1000 AND redirect_url ~ '^https://');
