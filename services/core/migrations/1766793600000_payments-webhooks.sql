-- Up Migration
-- Phase 8, week 2 (P8-A3, P8-A4, P8-SEC2, P8-SEC3, P8-T2; docs/phase-8/01 §2.2, §3.2, §4.1): the provider's webhooks and
-- the payment state machine. SIMULATED provider only (founder decision P8-DEC1 (a)): no agreement, no sandbox, no money.
-- The provider's signature and time window are checked by its adapter before this is called (a refused webhook never
-- reaches the database). Here:
--   - The provider's event id is kept once (P8-A4): a webhook delivered twice changes nothing the second time.
--   - The amount and currency must be the intent's (P8-SEC3). Otherwise the event is recorded, refused, and alerted on;
--     the intent does not move.
--   - A success moves an intent to `succeeded` only if no other intent of the fee succeeded (P8-AC1). A second charge
--     of a paid fee (a late success on an attempt that was replaced) moves that intent to `duplicate`: the money is
--     owed back, and the refund is week 4. A success closes any other open attempt of the fee (`cancelled`), so that
--     its page is no longer offered.
--   - A failure moves only an open intent (`created`, `pending`) to `failed`; it never undoes a success.
--   - Events that change nothing (a success reported again under another event id, a failure after a success) are
--     recorded as `no-change`, so their event id is kept too.
-- Locks in the order of migration 1766707200000: the case's fee (an advisory lock), then the intent's row.

ALTER TABLE payments.payment_intent DROP CONSTRAINT payment_intent_state_check,
  ADD CONSTRAINT payment_intent_state_check CHECK (state IN ('created', 'pending', 'succeeded', 'failed', 'cancelled', 'expired', 'duplicate',
                                                              'refund-pending', 'refunded', 'partially-refunded'));
-- When CIVORA learnt that the provider charged this intent.
ALTER TABLE payments.payment_intent ADD COLUMN paid_at timestamptz;
ALTER TABLE payments.payment_intent ADD CONSTRAINT payment_intent_paid_at
  CHECK ((state IN ('succeeded', 'duplicate', 'refund-pending', 'refunded', 'partially-refunded')) = (paid_at IS NOT NULL));
COMMENT ON COLUMN payments.payment_intent.paid_at IS 'When the provider''s success was applied. Set for succeeded and duplicate (a second charge of a paid fee, owed back) and kept through refunds.';

ALTER TABLE payments.payment_event DROP CONSTRAINT payment_event_kind_check,
  ADD CONSTRAINT payment_event_kind_check CHECK (kind IN ('created', 'sent-to-provider', 'expired', 'succeeded', 'failed', 'cancelled', 'duplicate',
                                                           'amount-mismatch', 'no-change'));
-- The time the provider gives for its event (its clock, not CIVORA's).
ALTER TABLE payments.payment_event ADD COLUMN provider_at timestamptz;
ALTER TABLE payments.payment_event ADD CONSTRAINT payment_event_provider_source
  CHECK ((source <> 'provider' OR provider_event_id IS NOT NULL) AND (provider_at IS NULL OR source = 'provider'));

ALTER TABLE payments.outbox DROP CONSTRAINT outbox_event_type_check,
  ADD CONSTRAINT outbox_event_type_check CHECK (event_type IN ('payment.created', 'payment.sent-to-provider', 'payment.expired', 'payment.succeeded',
                                                                'payment.failed', 'payment.cancelled', 'payment.duplicate', 'payment.amount-mismatch'));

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

-- Down Migration
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM payments.payment_event WHERE kind NOT IN ('created', 'sent-to-provider', 'expired'))
     OR EXISTS (SELECT 1 FROM payments.payment_intent WHERE state NOT IN ('created', 'pending', 'expired')) THEN
    RAISE EXCEPTION 'provider events were applied; going below Phase 8 week 2 would lose them' USING ERRCODE = '55000';
  END IF;
END $$;
DROP FUNCTION payments.apply_provider_event(text, text, text, uuid, text, bigint, text, timestamptz);
DROP FUNCTION payments.log_provider_event(payments.payment_intent, timestamptz, text, text, text, bigint, text, timestamptz);
ALTER TABLE payments.outbox DROP CONSTRAINT outbox_event_type_check,
  ADD CONSTRAINT outbox_event_type_check CHECK (event_type IN ('payment.created', 'payment.sent-to-provider', 'payment.expired'));
ALTER TABLE payments.payment_event DROP CONSTRAINT payment_event_provider_source;
ALTER TABLE payments.payment_event DROP COLUMN provider_at;
ALTER TABLE payments.payment_event DROP CONSTRAINT payment_event_kind_check,
  ADD CONSTRAINT payment_event_kind_check CHECK (kind IN ('created', 'sent-to-provider', 'expired'));
ALTER TABLE payments.payment_intent DROP CONSTRAINT payment_intent_paid_at;
ALTER TABLE payments.payment_intent DROP COLUMN paid_at;
ALTER TABLE payments.payment_intent DROP CONSTRAINT payment_intent_state_check,
  ADD CONSTRAINT payment_intent_state_check CHECK (state IN ('created', 'pending', 'succeeded', 'failed', 'cancelled', 'expired',
                                                              'refund-pending', 'refunded', 'partially-refunded'));
