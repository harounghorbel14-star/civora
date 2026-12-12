-- Up Migration
-- Phase 8, week 2 (P8-AC1; docs/phase-8/01 §2.3): no second charge across attempts. SIMULATED provider only (founder
-- decision P8-DEC1 (a)). On top of migration 1766793600000 (the webhooks), which let a second charge happen when an
-- attempt paid on the provider's page (its webhook late) was marked expired on CIVORA's clock and replaced:
--   - An attempt whose provider page may still take a payment is "unsettled": open (`created`, `pending`) or declined
--     (`failed`: the citizen can try again on the same page until it closes). At most one per fee.
--   - Before another attempt replaces an unsettled one, the provider is asked what became of it: `create_intent` raises
--     P8004 with its id; the API asks the provider, cancels the page if it is still payable, and applies the answer with
--     `apply_provider_status`. Nothing is marked expired on CIVORA's clock alone any more.
--   - A success returns the other attempts it closed (`cancelled`), so that the API closes their pages at the provider.
-- Locks in the order of migration 1766707200000: the case's fee (an advisory lock), then the intent's row.

-- At most one unsettled attempt per fee (replaces "one open attempt" of migration 1766707200000).
DROP INDEX payments.payment_intent_one_open;
CREATE UNIQUE INDEX payment_intent_one_unsettled ON payments.payment_intent (case_id, fee_code) WHERE state IN ('created', 'pending', 'failed');

-- New signatures: the source of what the provider said, and the attempts a success closed.
DROP FUNCTION payments.apply_provider_event(text, text, text, uuid, text, bigint, text, timestamptz);
DROP FUNCTION payments.log_provider_event(payments.payment_intent, timestamptz, text, text, text, bigint, text, timestamptz);

-- What the provider said about an intent: the history, and an outbox entry unless it changed nothing. Source
-- `provider`: a webhook (with its event id and time); `reconciliation`: CIVORA asked the provider (no event id).
CREATE FUNCTION payments.log_provider_event(p_intent payments.payment_intent, p_at timestamptz, p_kind text, p_source text, p_provider text,
    p_event_id text, p_amount bigint, p_currency text, p_provider_at timestamptz) RETURNS void
  LANGUAGE plpgsql SET search_path = pg_catalog, payments AS $$
DECLARE
  v_seq integer := next_seq(p_intent.id);
BEGIN
  INSERT INTO payment_event (intent_id, seq, at, kind, source, provider, provider_event_id, amount, currency, state, provider_at)
  VALUES (p_intent.id, v_seq, p_at, p_kind, p_source, p_provider, p_event_id, p_amount, p_currency, p_intent.state, p_provider_at);
  IF p_kind <> 'no-change' THEN
    INSERT INTO outbox (event_type, intent_id, seq, payload)
    VALUES ('payment.' || p_kind, p_intent.id, v_seq, jsonb_strip_nulls(jsonb_build_object(
      'intentId', p_intent.id, 'reference', p_intent.reference, 'tenantId', p_intent.tenant_id, 'officeId', p_intent.office_id,
      'caseId', p_intent.case_id, 'payerId', p_intent.payer_id, 'feeCode', p_intent.fee_code, 'amount', p_intent.amount,
      'currency', p_intent.currency, 'state', p_intent.state, 'at', utc_text(p_at), 'seq', v_seq, 'source', p_source,
      'reportedAmount', CASE WHEN p_kind = 'amount-mismatch' THEN p_amount END,
      'reportedCurrency', CASE WHEN p_kind = 'amount-mismatch' THEN p_currency END)));
  END IF;
END $$;

-- The provider charged this intent (a webhook or CIVORA's question; the amount and currency are already checked).
--   no-change          the intent was already paid (succeeded, duplicate or a refund state)
--   duplicate-payment  another intent of the fee is paid: this one is `duplicate` (owed back, week 4)
--   applied            `succeeded`; any other unsettled attempt of the fee is `cancelled`, and its id returned so that
--                      the API closes its page at the provider
-- The caller holds the fee's lock and the intent's row.
CREATE FUNCTION payments.settle_success(p_i payments.payment_intent, p_provider_ref text, p_at timestamptz, p_source text, p_provider text,
    p_event_id text, p_amount bigint, p_currency text, p_provider_at timestamptz)
  RETURNS TABLE (outcome text, intent_state text, cancelled uuid[])
  LANGUAGE plpgsql SET search_path = pg_catalog, payments AS $$
DECLARE
  v_i    payment_intent := p_i;
  v_o    payment_intent;
  v_gone uuid[] := '{}';
BEGIN
  IF v_i.state IN ('succeeded', 'duplicate', 'refund-pending', 'refunded', 'partially-refunded') THEN
    -- A webhook's event id is kept even when it changes nothing; a status read changes nothing and is not recorded.
    IF p_source = 'provider' THEN
      PERFORM log_provider_event(v_i, p_at, 'no-change', p_source, p_provider, p_event_id, p_amount, p_currency, p_provider_at);
    END IF;
    RETURN QUERY SELECT 'no-change'::text, v_i.state, v_gone;
    RETURN;
  END IF;
  -- created, pending, failed, expired or cancelled: the provider charged this intent.
  IF EXISTS (SELECT 1 FROM payment_intent o WHERE o.case_id = v_i.case_id AND o.fee_code = v_i.fee_code AND o.id <> v_i.id
              AND o.state IN ('succeeded', 'refund-pending', 'refunded', 'partially-refunded')) THEN
    UPDATE payment_intent i SET state = 'duplicate', provider_ref = p_provider_ref, paid_at = p_at, version = i.version + 1, updated_at = p_at
     WHERE i.id = v_i.id RETURNING * INTO v_i;
    PERFORM log_provider_event(v_i, p_at, 'duplicate', p_source, p_provider, p_event_id, p_amount, p_currency, p_provider_at);
    RETURN QUERY SELECT 'duplicate-payment'::text, v_i.state, v_gone;
    RETURN;
  END IF;
  UPDATE payment_intent i SET state = 'succeeded', provider_ref = p_provider_ref, paid_at = p_at, version = i.version + 1, updated_at = p_at
   WHERE i.id = v_i.id RETURNING * INTO v_i;
  PERFORM log_provider_event(v_i, p_at, 'succeeded', p_source, p_provider, p_event_id, p_amount, p_currency, p_provider_at);
  -- The fee is paid: another unsettled attempt is closed here, and its page at the provider by the API.
  FOR v_o IN SELECT * FROM payment_intent o WHERE o.case_id = v_i.case_id AND o.fee_code = v_i.fee_code AND o.id <> v_i.id
              AND o.state IN ('created', 'pending', 'failed') ORDER BY o.id FOR UPDATE LOOP
    UPDATE payment_intent i SET state = 'cancelled', version = i.version + 1, updated_at = p_at WHERE i.id = v_o.id RETURNING * INTO v_o;
    PERFORM log_change(v_o, next_seq(v_o.id), p_at, 'cancelled', 'system', NULL);
    v_gone := v_gone || v_o.id;
  END LOOP;
  RETURN QUERY SELECT 'applied'::text, v_i.state, v_gone;
END $$;

-- P8-A3. Applies one verified provider event (`payment.succeeded` or `payment.failed`; refunds are week 4).
-- Returns what happened, and the attempts a success closed (`cancelled`, to be closed at the provider too):
--   applied            the intent moved (to succeeded or failed)
--   duplicate-payment  the fee was already paid by another intent: this one is now `duplicate` (owed back, week 4)
--   no-change          recorded; the intent stays as it is
--   amount-mismatch    recorded and refused: the amount or currency is not the intent's (P8-SEC3); alerted on
--   duplicate-event    this provider's event id was applied before: nothing done (P8-A4)
--   unknown-intent     no intent of this provider with this id and reference: nothing recorded
-- Called for the provider, never for a person (42501 if the call carries a person or a tenant). 22023: not an event.
CREATE FUNCTION payments.apply_provider_event(p_provider text, p_event_id text, p_kind text, p_intent uuid, p_provider_ref text,
    p_amount bigint, p_currency text, p_provider_at timestamptz)
  RETURNS TABLE (outcome text, intent uuid, intent_state text, cancelled uuid[])
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, payments AS $$
DECLARE
  v_i  payment_intent;
  v_at timestamptz;
BEGIN
  IF current_person() IS NOT NULL OR current_tenant() IS NOT NULL THEN
    RAISE EXCEPTION 'a provider''s event is applied for the provider, not for a person' USING ERRCODE = '42501';
  END IF;
  IF p_kind IS NULL OR p_kind NOT IN ('payment.succeeded', 'payment.failed') THEN
    RAISE EXCEPTION 'not a payment event' USING ERRCODE = '22023';
  END IF;
  IF p_provider IS NULL OR p_provider !~ '^[a-z][a-z0-9-]{1,31}$' OR p_intent IS NULL OR p_provider_at IS NULL
     OR p_event_id IS NULL OR p_event_id !~ '^[A-Za-z0-9_-]{1,128}$' OR p_event_id ~ '^[0-9]{13,19}$'
     OR p_provider_ref IS NULL OR p_provider_ref !~ '^[A-Za-z0-9_-]{1,128}$' OR p_provider_ref ~ '^[0-9]{13,19}$'
     OR p_amount IS NULL OR p_amount NOT BETWEEN 1 AND 10000000 OR p_currency IS NULL OR p_currency !~ '^[A-Z]{3}$' THEN
    RAISE EXCEPTION 'not a provider event' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_i FROM payment_intent i WHERE i.id = p_intent;
  IF NOT FOUND OR v_i.provider <> p_provider THEN
    RETURN QUERY SELECT 'unknown-intent'::text, NULL::uuid, NULL::text, '{}'::uuid[];
    RETURN;
  END IF;
  -- The fee, then the row: two deliveries of one event, or events of two attempts of one fee, wait for each other.
  PERFORM pg_advisory_xact_lock(hashtextextended('payments:fee:' || v_i.case_id::text || ':' || v_i.fee_code, 0));
  SELECT * INTO v_i FROM payment_intent i WHERE i.id = p_intent FOR UPDATE;
  IF EXISTS (SELECT 1 FROM payment_event e WHERE e.provider = p_provider AND e.provider_event_id = p_event_id) THEN
    RETURN QUERY SELECT 'duplicate-event'::text, v_i.id, v_i.state, '{}'::uuid[];
    RETURN;
  END IF;
  IF v_i.provider_ref IS DISTINCT FROM p_provider_ref THEN
    -- The event names this intent but another payment at the provider: not this intent's.
    IF v_i.provider_ref IS NOT NULL
       OR EXISTS (SELECT 1 FROM payment_intent o WHERE o.provider = p_provider AND o.provider_ref = p_provider_ref) THEN
      RETURN QUERY SELECT 'unknown-intent'::text, NULL::uuid, NULL::text, '{}'::uuid[];
      RETURN;
    END IF;
    -- No reference yet: the provider recorded the payment but its answer never reached CIVORA (a timeout after it was
    -- recorded). The signed event names the intent; its reference is taken from it.
  END IF;
  v_at := clock_timestamp();
  IF p_amount <> v_i.amount OR p_currency <> v_i.currency THEN
    PERFORM log_provider_event(v_i, v_at, 'amount-mismatch', 'provider', p_provider, p_event_id, p_amount, p_currency, p_provider_at);
    RETURN QUERY SELECT 'amount-mismatch'::text, v_i.id, v_i.state, '{}'::uuid[];
    RETURN;
  END IF;

  IF p_kind = 'payment.succeeded' THEN
    RETURN QUERY SELECT s.outcome, v_i.id, s.intent_state, s.cancelled
      FROM settle_success(v_i, p_provider_ref, v_at, 'provider', p_provider, p_event_id, p_amount, p_currency, p_provider_at) s;
    RETURN;
  END IF;

  -- payment.failed: only an open attempt fails; a failure never undoes a success, and a closed attempt stays closed. A
  -- failed attempt stays unsettled: the provider's page may still take another try.
  IF v_i.state IN ('created', 'pending') THEN
    UPDATE payment_intent i SET state = 'failed', provider_ref = p_provider_ref, version = i.version + 1, updated_at = v_at
     WHERE i.id = v_i.id RETURNING * INTO v_i;
    PERFORM log_provider_event(v_i, v_at, 'failed', 'provider', p_provider, p_event_id, p_amount, p_currency, p_provider_at);
    RETURN QUERY SELECT 'applied'::text, v_i.id, v_i.state, '{}'::uuid[];
    RETURN;
  END IF;
  PERFORM log_provider_event(v_i, v_at, 'no-change', 'provider', p_provider, p_event_id, p_amount, p_currency, p_provider_at);
  RETURN QUERY SELECT 'no-change'::text, v_i.id, v_i.state, '{}'::uuid[];
END $$;

-- P8-AC1. What the provider says when CIVORA asks about an unsettled attempt (after P8004, or after a success closed
-- another attempt): only a final answer is applied (`charged`, `expired`, `cancelled`, `none`); a payment the
-- provider's page can still take (`awaiting`, `declined`) is cancelled at the provider first (22023 here).
--   charged      the amount and currency are checked (amount-mismatch otherwise, recorded and alerted on), then as a
--                webhook's success: applied, duplicate-payment or no-change
--   expired, none
--                an unsettled attempt is `expired`; `none` with a provider reference already known is refused
--                (unknown-intent): the provider contradicts what it answered before
--   cancelled    an unsettled attempt is `cancelled`
-- Otherwise no-change, not recorded. Events are recorded with source `reconciliation` and no event id. Called for the
-- system, never for a person (42501).
CREATE FUNCTION payments.apply_provider_status(p_provider text, p_intent uuid, p_provider_ref text, p_state text, p_amount bigint, p_currency text)
  RETURNS TABLE (outcome text, intent uuid, intent_state text, cancelled uuid[])
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, payments AS $$
DECLARE
  v_i  payment_intent;
  v_at timestamptz;
BEGIN
  IF current_person() IS NOT NULL OR current_tenant() IS NOT NULL THEN
    RAISE EXCEPTION 'a provider''s answer is applied for the system, not for a person' USING ERRCODE = '42501';
  END IF;
  IF p_state IS NULL OR p_state NOT IN ('charged', 'expired', 'cancelled', 'none') THEN
    RAISE EXCEPTION 'only a final answer of the provider is applied; a payable page is cancelled first' USING ERRCODE = '22023';
  END IF;
  IF p_provider IS NULL OR p_provider !~ '^[a-z][a-z0-9-]{1,31}$' OR p_intent IS NULL
     OR (p_provider_ref IS NOT NULL AND (p_provider_ref !~ '^[A-Za-z0-9_-]{1,128}$' OR p_provider_ref ~ '^[0-9]{13,19}$'))
     OR (p_state = 'none' AND p_provider_ref IS NOT NULL)
     OR (p_state = 'charged' AND (p_provider_ref IS NULL OR p_amount IS NULL OR p_amount NOT BETWEEN 1 AND 10000000
                                  OR p_currency IS NULL OR p_currency !~ '^[A-Z]{3}$'))
     OR (p_state <> 'charged' AND (p_amount IS NOT NULL OR p_currency IS NOT NULL)) THEN
    RAISE EXCEPTION 'not a provider answer' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_i FROM payment_intent i WHERE i.id = p_intent;
  IF NOT FOUND OR v_i.provider <> p_provider THEN
    RETURN QUERY SELECT 'unknown-intent'::text, NULL::uuid, NULL::text, '{}'::uuid[];
    RETURN;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('payments:fee:' || v_i.case_id::text || ':' || v_i.fee_code, 0));
  SELECT * INTO v_i FROM payment_intent i WHERE i.id = p_intent FOR UPDATE;
  IF p_state = 'none' AND v_i.provider_ref IS NOT NULL THEN
    RETURN QUERY SELECT 'unknown-intent'::text, v_i.id, v_i.state, '{}'::uuid[];
    RETURN;
  END IF;
  IF p_provider_ref IS NOT NULL AND v_i.provider_ref IS DISTINCT FROM p_provider_ref
     AND (v_i.provider_ref IS NOT NULL
          OR EXISTS (SELECT 1 FROM payment_intent o WHERE o.provider = p_provider AND o.provider_ref = p_provider_ref)) THEN
    RETURN QUERY SELECT 'unknown-intent'::text, v_i.id, v_i.state, '{}'::uuid[];
    RETURN;
  END IF;
  v_at := clock_timestamp();
  IF p_state = 'charged' THEN
    IF p_amount <> v_i.amount OR p_currency <> v_i.currency THEN
      PERFORM log_provider_event(v_i, v_at, 'amount-mismatch', 'reconciliation', p_provider, NULL, p_amount, p_currency, NULL);
      RETURN QUERY SELECT 'amount-mismatch'::text, v_i.id, v_i.state, '{}'::uuid[];
      RETURN;
    END IF;
    RETURN QUERY SELECT s.outcome, v_i.id, s.intent_state, s.cancelled
      FROM settle_success(v_i, p_provider_ref, v_at, 'reconciliation', p_provider, NULL, p_amount, p_currency, NULL) s;
    RETURN;
  END IF;
  IF v_i.state IN ('created', 'pending', 'failed') THEN
    UPDATE payment_intent i SET state = CASE p_state WHEN 'cancelled' THEN 'cancelled' ELSE 'expired' END,
           provider_ref = coalesce(i.provider_ref, p_provider_ref), version = i.version + 1, updated_at = v_at
     WHERE i.id = v_i.id RETURNING * INTO v_i;
    PERFORM log_provider_event(v_i, v_at, v_i.state, 'reconciliation', p_provider, NULL, v_i.amount, v_i.currency, NULL);
    RETURN QUERY SELECT 'applied'::text, v_i.id, v_i.state, '{}'::uuid[];
    RETURN;
  END IF;
  RETURN QUERY SELECT 'no-change'::text, v_i.id, v_i.state, '{}'::uuid[];
END $$;

-- Week 1's create_intent, except for an earlier attempt of the fee that is unsettled: while it is open, P8003 as before;
-- past its expiry, or declined, P8004 with its id (it used to be marked expired here, on CIVORA's clock alone).
CREATE OR REPLACE FUNCTION payments.create_intent(p_case uuid, p_tenant uuid, p_office uuid, p_case_type text, p_case_type_version text,
    p_fee_code text, p_amount bigint, p_currency text, p_provider text, p_mode text, p_key uuid, p_digest text, p_ttl_seconds integer)
  RETURNS TABLE (id uuid, created boolean)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, payments AS $$
DECLARE
  v_person uuid := current_person();
  v_found  payment_intent;
  v_new    payment_intent;
  v_ref    text;
  v_at     timestamptz;
BEGIN
  IF v_person IS NULL OR current_tenant() IS NOT NULL THEN
    RAISE EXCEPTION 'a fee is paid by a citizen for their own case' USING ERRCODE = '42501';
  END IF;
  IF p_key IS NULL OR p_digest IS NULL OR p_case IS NULL OR p_tenant IS NULL THEN
    RAISE EXCEPTION 'the case, the idempotency key and the request digest are required' USING ERRCODE = '22023';
  END IF;
  IF p_ttl_seconds IS NULL OR p_ttl_seconds NOT BETWEEN 60 AND 86400 THEN
    RAISE EXCEPTION 'an intent is open for 60 seconds to one day' USING ERRCODE = '22023';
  END IF;
  -- The key first: two requests with the same key wait for each other, then the second finds the first's intent.
  PERFORM pg_advisory_xact_lock(hashtextextended('payments:key:' || v_person::text || ':' || p_key::text, 0));
  SELECT * INTO v_found FROM payment_intent i WHERE i.payer_id = v_person AND i.idempotency_key = p_key;
  IF FOUND THEN
    IF v_found.request_digest <> p_digest THEN
      RAISE EXCEPTION 'this Idempotency-Key was used with another request' USING ERRCODE = 'P8001';
    END IF;
    RETURN QUERY SELECT v_found.id, false;
    RETURN;
  END IF;
  -- Then the fee: one attempt at a time, and never after it is paid.
  PERFORM pg_advisory_xact_lock(hashtextextended('payments:fee:' || p_case::text || ':' || p_fee_code, 0));
  IF EXISTS (SELECT 1 FROM payment_intent i WHERE i.case_id = p_case AND i.fee_code = p_fee_code
              AND i.state IN ('succeeded', 'refund-pending', 'refunded', 'partially-refunded')) THEN
    RAISE EXCEPTION 'this fee is already paid' USING ERRCODE = 'P8002';
  END IF;
  SELECT * INTO v_found FROM payment_intent i WHERE i.case_id = p_case AND i.fee_code = p_fee_code AND i.state IN ('created', 'pending', 'failed')
     FOR UPDATE;
  IF FOUND THEN
    IF v_found.state <> 'failed' AND v_found.expires_at > now() THEN
      IF v_found.payer_id = v_person THEN
        RAISE EXCEPTION 'a payment of this fee is already open' USING ERRCODE = 'P8003', HINT = v_found.id::text;
      END IF;
      RAISE EXCEPTION 'a payment of this fee is already open' USING ERRCODE = 'P8003';
    END IF;
    -- Past its expiry, or declined: its page at the provider may still take a payment. The API asks the provider and
    -- applies the answer (apply_provider_status) before trying again; the id is for the API, never for the client.
    RAISE EXCEPTION 'an earlier attempt of this fee is not settled with the provider' USING ERRCODE = 'P8004', HINT = v_found.id::text;
  END IF;
  -- A reference people can read out (48 random bits), not one already used.
  LOOP
    v_ref := 'PAY-' || regexp_replace(upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 12)), '^(.{4})(.{4})(.{4})$', '\1-\2-\3');
    EXIT WHEN NOT EXISTS (SELECT 1 FROM payment_intent i WHERE i.reference = v_ref);
  END LOOP;
  v_at := clock_timestamp();
  INSERT INTO payment_intent (reference, tenant_id, office_id, case_id, case_type, case_type_version, fee_code, amount, currency, payer_id,
                              provider, mode, state, idempotency_key, request_digest, expires_at, created_at, updated_at)
  VALUES (v_ref, p_tenant, p_office, p_case, p_case_type, p_case_type_version, p_fee_code, p_amount, p_currency, v_person,
          p_provider, p_mode, 'created', p_key, p_digest, v_at + make_interval(secs => p_ttl_seconds), v_at, v_at)
  RETURNING * INTO v_new;
  PERFORM log_change(v_new, 1, v_at, 'created', 'api', v_person);
  RETURN QUERY SELECT v_new.id, true;
END $$;

REVOKE ALL ON FUNCTION payments.log_provider_event(payments.payment_intent, timestamptz, text, text, text, text, bigint, text, timestamptz),
  payments.settle_success(payments.payment_intent, text, timestamptz, text, text, text, bigint, text, timestamptz),
  payments.apply_provider_event(text, text, text, uuid, text, bigint, text, timestamptz),
  payments.apply_provider_status(text, uuid, text, text, bigint, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION payments.apply_provider_event(text, text, text, uuid, text, bigint, text, timestamptz),
  payments.apply_provider_status(text, uuid, text, text, bigint, text) TO civora_core_app;

-- Down Migration
-- Back to migration 1766793600000: its functions, week 1's create_intent and "one open attempt". Every state and event
-- this migration writes is valid there (reconciliation was already a source); at most one attempt per fee is open.
DROP FUNCTION payments.apply_provider_status(text, uuid, text, text, bigint, text);
DROP FUNCTION payments.apply_provider_event(text, text, text, uuid, text, bigint, text, timestamptz);
DROP FUNCTION payments.settle_success(payments.payment_intent, text, timestamptz, text, text, text, bigint, text, timestamptz);
DROP FUNCTION payments.log_provider_event(payments.payment_intent, timestamptz, text, text, text, text, bigint, text, timestamptz);

-- A provider's event on an intent: the history, and an outbox entry unless it changed nothing.
CREATE FUNCTION payments.log_provider_event(p_intent payments.payment_intent, p_at timestamptz, p_kind text, p_provider text, p_event_id text,
    p_amount bigint, p_currency text, p_provider_at timestamptz) RETURNS void
  LANGUAGE plpgsql SET search_path = pg_catalog, payments AS $$
DECLARE
  v_seq integer := next_seq(p_intent.id);
BEGIN
  INSERT INTO payment_event (intent_id, seq, at, kind, source, provider, provider_event_id, amount, currency, state, provider_at)
  VALUES (p_intent.id, v_seq, p_at, p_kind, 'provider', p_provider, p_event_id, p_amount, p_currency, p_intent.state, p_provider_at);
  IF p_kind <> 'no-change' THEN
    INSERT INTO outbox (event_type, intent_id, seq, payload)
    VALUES ('payment.' || p_kind, p_intent.id, v_seq, jsonb_strip_nulls(jsonb_build_object(
      'intentId', p_intent.id, 'reference', p_intent.reference, 'tenantId', p_intent.tenant_id, 'officeId', p_intent.office_id,
      'caseId', p_intent.case_id, 'payerId', p_intent.payer_id, 'feeCode', p_intent.fee_code, 'amount', p_intent.amount,
      'currency', p_intent.currency, 'state', p_intent.state, 'at', utc_text(p_at), 'seq', v_seq, 'source', 'provider',
      'reportedAmount', CASE WHEN p_kind = 'amount-mismatch' THEN p_amount END,
      'reportedCurrency', CASE WHEN p_kind = 'amount-mismatch' THEN p_currency END)));
  END IF;
END $$;

-- P8-A3. Applies one verified provider event (`payment.succeeded` or `payment.failed`; refunds are week 4).
-- Returns what happened:
--   applied            the intent moved (to succeeded or failed)
--   duplicate-payment  the fee was already paid by another intent: this one is now `duplicate` (owed back, week 4)
--   no-change          recorded; the intent stays as it is
--   amount-mismatch    recorded and refused: the amount or currency is not the intent's (P8-SEC3); alerted on
--   duplicate-event    this provider's event id was applied before: nothing done (P8-A4)
--   unknown-intent     no intent of this provider with this id and reference: nothing recorded
-- Called for the provider, never for a person (42501 if the call carries a person or a tenant). 22023: not an event.
CREATE FUNCTION payments.apply_provider_event(p_provider text, p_event_id text, p_kind text, p_intent uuid, p_provider_ref text,
    p_amount bigint, p_currency text, p_provider_at timestamptz)
  RETURNS TABLE (outcome text, intent uuid, intent_state text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, payments AS $$
DECLARE
  v_i  payment_intent;
  v_o  payment_intent;
  v_at timestamptz;
BEGIN
  IF current_person() IS NOT NULL OR current_tenant() IS NOT NULL THEN
    RAISE EXCEPTION 'a provider''s event is applied for the provider, not for a person' USING ERRCODE = '42501';
  END IF;
  IF p_kind IS NULL OR p_kind NOT IN ('payment.succeeded', 'payment.failed') THEN
    RAISE EXCEPTION 'not a payment event' USING ERRCODE = '22023';
  END IF;
  IF p_provider IS NULL OR p_provider !~ '^[a-z][a-z0-9-]{1,31}$' OR p_intent IS NULL OR p_provider_at IS NULL
     OR p_event_id IS NULL OR p_event_id !~ '^[A-Za-z0-9_-]{1,128}$' OR p_event_id ~ '^[0-9]{13,19}$'
     OR p_provider_ref IS NULL OR p_provider_ref !~ '^[A-Za-z0-9_-]{1,128}$' OR p_provider_ref ~ '^[0-9]{13,19}$'
     OR p_amount IS NULL OR p_amount NOT BETWEEN 1 AND 10000000 OR p_currency IS NULL OR p_currency !~ '^[A-Z]{3}$' THEN
    RAISE EXCEPTION 'not a provider event' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_i FROM payment_intent i WHERE i.id = p_intent;
  IF NOT FOUND OR v_i.provider <> p_provider THEN
    RETURN QUERY SELECT 'unknown-intent'::text, NULL::uuid, NULL::text;
    RETURN;
  END IF;
  -- The fee, then the row: two deliveries of one event, or events of two attempts of one fee, wait for each other.
  PERFORM pg_advisory_xact_lock(hashtextextended('payments:fee:' || v_i.case_id::text || ':' || v_i.fee_code, 0));
  SELECT * INTO v_i FROM payment_intent i WHERE i.id = p_intent FOR UPDATE;
  IF EXISTS (SELECT 1 FROM payment_event e WHERE e.provider = p_provider AND e.provider_event_id = p_event_id) THEN
    RETURN QUERY SELECT 'duplicate-event'::text, v_i.id, v_i.state;
    RETURN;
  END IF;
  IF v_i.provider_ref IS DISTINCT FROM p_provider_ref THEN
    -- The event names this intent but another payment at the provider: not this intent's.
    IF v_i.provider_ref IS NOT NULL
       OR EXISTS (SELECT 1 FROM payment_intent o WHERE o.provider = p_provider AND o.provider_ref = p_provider_ref) THEN
      RETURN QUERY SELECT 'unknown-intent'::text, NULL::uuid, NULL::text;
      RETURN;
    END IF;
    -- No reference yet: the provider recorded the payment but its answer never reached CIVORA (a timeout after it was
    -- recorded). The signed event names the intent; its reference is taken from it.
  END IF;
  v_at := clock_timestamp();
  IF p_amount <> v_i.amount OR p_currency <> v_i.currency THEN
    PERFORM log_provider_event(v_i, v_at, 'amount-mismatch', p_provider, p_event_id, p_amount, p_currency, p_provider_at);
    RETURN QUERY SELECT 'amount-mismatch'::text, v_i.id, v_i.state;
    RETURN;
  END IF;

  IF p_kind = 'payment.succeeded' THEN
    IF v_i.state IN ('succeeded', 'duplicate', 'refund-pending', 'refunded', 'partially-refunded') THEN
      PERFORM log_provider_event(v_i, v_at, 'no-change', p_provider, p_event_id, p_amount, p_currency, p_provider_at);
      RETURN QUERY SELECT 'no-change'::text, v_i.id, v_i.state;
      RETURN;
    END IF;
    -- created, pending, expired, failed or cancelled: the provider charged this intent.
    IF EXISTS (SELECT 1 FROM payment_intent o WHERE o.case_id = v_i.case_id AND o.fee_code = v_i.fee_code AND o.id <> v_i.id
                AND o.state IN ('succeeded', 'refund-pending', 'refunded', 'partially-refunded')) THEN
      UPDATE payment_intent i SET state = 'duplicate', provider_ref = p_provider_ref, paid_at = v_at, version = i.version + 1, updated_at = v_at
       WHERE i.id = v_i.id RETURNING * INTO v_i;
      PERFORM log_provider_event(v_i, v_at, 'duplicate', p_provider, p_event_id, p_amount, p_currency, p_provider_at);
      RETURN QUERY SELECT 'duplicate-payment'::text, v_i.id, v_i.state;
      RETURN;
    END IF;
    UPDATE payment_intent i SET state = 'succeeded', provider_ref = p_provider_ref, paid_at = v_at, version = i.version + 1, updated_at = v_at
     WHERE i.id = v_i.id RETURNING * INTO v_i;
    PERFORM log_provider_event(v_i, v_at, 'succeeded', p_provider, p_event_id, p_amount, p_currency, p_provider_at);
    -- The fee is paid: another open attempt is closed, so that its page is no longer offered.
    FOR v_o IN SELECT * FROM payment_intent o WHERE o.case_id = v_i.case_id AND o.fee_code = v_i.fee_code AND o.id <> v_i.id
                AND o.state IN ('created', 'pending') ORDER BY o.id FOR UPDATE LOOP
      UPDATE payment_intent i SET state = 'cancelled', version = i.version + 1, updated_at = v_at WHERE i.id = v_o.id RETURNING * INTO v_o;
      PERFORM log_change(v_o, next_seq(v_o.id), v_at, 'cancelled', 'system', NULL);
    END LOOP;
    RETURN QUERY SELECT 'applied'::text, v_i.id, v_i.state;
    RETURN;
  END IF;

  -- payment.failed: only an open attempt fails; a failure never undoes a success, and a closed attempt stays closed.
  IF v_i.state IN ('created', 'pending') THEN
    UPDATE payment_intent i SET state = 'failed', provider_ref = p_provider_ref, version = i.version + 1, updated_at = v_at
     WHERE i.id = v_i.id RETURNING * INTO v_i;
    PERFORM log_provider_event(v_i, v_at, 'failed', p_provider, p_event_id, p_amount, p_currency, p_provider_at);
    RETURN QUERY SELECT 'applied'::text, v_i.id, v_i.state;
    RETURN;
  END IF;
  PERFORM log_provider_event(v_i, v_at, 'no-change', p_provider, p_event_id, p_amount, p_currency, p_provider_at);
  RETURN QUERY SELECT 'no-change'::text, v_i.id, v_i.state;
END $$;

REVOKE ALL ON FUNCTION payments.log_provider_event(payments.payment_intent, timestamptz, text, text, text, bigint, text, timestamptz),
  payments.apply_provider_event(text, text, text, uuid, text, bigint, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION payments.apply_provider_event(text, text, text, uuid, text, bigint, text, timestamptz) TO civora_core_app;

-- Week 1's create_intent.
CREATE OR REPLACE FUNCTION payments.create_intent(p_case uuid, p_tenant uuid, p_office uuid, p_case_type text, p_case_type_version text,
    p_fee_code text, p_amount bigint, p_currency text, p_provider text, p_mode text, p_key uuid, p_digest text, p_ttl_seconds integer)
  RETURNS TABLE (id uuid, created boolean)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, payments AS $$
DECLARE
  v_person uuid := current_person();
  v_found  payment_intent;
  v_new    payment_intent;
  v_ref    text;
  v_at     timestamptz;
BEGIN
  IF v_person IS NULL OR current_tenant() IS NOT NULL THEN
    RAISE EXCEPTION 'a fee is paid by a citizen for their own case' USING ERRCODE = '42501';
  END IF;
  IF p_key IS NULL OR p_digest IS NULL OR p_case IS NULL OR p_tenant IS NULL THEN
    RAISE EXCEPTION 'the case, the idempotency key and the request digest are required' USING ERRCODE = '22023';
  END IF;
  IF p_ttl_seconds IS NULL OR p_ttl_seconds NOT BETWEEN 60 AND 86400 THEN
    RAISE EXCEPTION 'an intent is open for 60 seconds to one day' USING ERRCODE = '22023';
  END IF;
  -- The key first: two requests with the same key wait for each other, then the second finds the first's intent.
  PERFORM pg_advisory_xact_lock(hashtextextended('payments:key:' || v_person::text || ':' || p_key::text, 0));
  SELECT * INTO v_found FROM payment_intent i WHERE i.payer_id = v_person AND i.idempotency_key = p_key;
  IF FOUND THEN
    IF v_found.request_digest <> p_digest THEN
      RAISE EXCEPTION 'this Idempotency-Key was used with another request' USING ERRCODE = 'P8001';
    END IF;
    RETURN QUERY SELECT v_found.id, false;
    RETURN;
  END IF;
  -- Then the fee: one attempt at a time, and never after it is paid.
  PERFORM pg_advisory_xact_lock(hashtextextended('payments:fee:' || p_case::text || ':' || p_fee_code, 0));
  IF EXISTS (SELECT 1 FROM payment_intent i WHERE i.case_id = p_case AND i.fee_code = p_fee_code
              AND i.state IN ('succeeded', 'refund-pending', 'refunded', 'partially-refunded')) THEN
    RAISE EXCEPTION 'this fee is already paid' USING ERRCODE = 'P8002';
  END IF;
  SELECT * INTO v_found FROM payment_intent i WHERE i.case_id = p_case AND i.fee_code = p_fee_code AND i.state IN ('created', 'pending') FOR UPDATE;
  IF FOUND THEN
    IF v_found.expires_at > now() THEN
      IF v_found.payer_id = v_person THEN
        RAISE EXCEPTION 'a payment of this fee is already open' USING ERRCODE = 'P8003', HINT = v_found.id::text;
      END IF;
      RAISE EXCEPTION 'a payment of this fee is already open' USING ERRCODE = 'P8003';
    END IF;
    v_at := clock_timestamp();
    UPDATE payment_intent i SET state = 'expired', version = i.version + 1, updated_at = v_at WHERE i.id = v_found.id RETURNING * INTO v_found;
    PERFORM log_change(v_found, next_seq(v_found.id), v_at, 'expired', 'system', NULL);
  END IF;
  -- A reference people can read out (48 random bits), not one already used.
  LOOP
    v_ref := 'PAY-' || regexp_replace(upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 12)), '^(.{4})(.{4})(.{4})$', '\1-\2-\3');
    EXIT WHEN NOT EXISTS (SELECT 1 FROM payment_intent i WHERE i.reference = v_ref);
  END LOOP;
  v_at := clock_timestamp();
  INSERT INTO payment_intent (reference, tenant_id, office_id, case_id, case_type, case_type_version, fee_code, amount, currency, payer_id,
                              provider, mode, state, idempotency_key, request_digest, expires_at, created_at, updated_at)
  VALUES (v_ref, p_tenant, p_office, p_case, p_case_type, p_case_type_version, p_fee_code, p_amount, p_currency, v_person,
          p_provider, p_mode, 'created', p_key, p_digest, v_at + make_interval(secs => p_ttl_seconds), v_at, v_at)
  RETURNING * INTO v_new;
  PERFORM log_change(v_new, 1, v_at, 'created', 'api', v_person);
  RETURN QUERY SELECT v_new.id, true;
END $$;

DROP INDEX payments.payment_intent_one_unsettled;
CREATE UNIQUE INDEX payment_intent_one_open ON payments.payment_intent (case_id, fee_code) WHERE state IN ('created', 'pending');
