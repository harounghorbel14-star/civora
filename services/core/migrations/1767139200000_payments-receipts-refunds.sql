-- Up Migration
-- Phase 8, week 4 (P8-F2, P8-F3, P8-DB3; docs/phase-8/01 §2.5, §2.6): receipts and refunds started by the institution.
-- SIMULATED provider only (founder decision P8-DEC1 (a)): no agreement, no sandbox, no money.
--   - A receipt for every charge the provider made: a payment (`succeeded`) and a second charge of a paid fee
--     (`duplicate`, money the institution holds and owes back). It is written in the same transaction as the payment it
--     records, numbered without gaps per institution (a rolled-back payment takes no number), and never changed. A
--     refund that succeeded has its own receipt, which refers to the payment's. Its legal value is an open question
--     (Q8-4): until counsel answers, every receipt is a prototype, and says so while the provider is simulated.
--   - A refund is started by a member of staff for one payment of the case the API authorised (Cedar `payment:refund`),
--     with an Idempotency-Key. Above an amount set by the institution it waits for a second member of staff (Cedar
--     `payment:refund-approve`), never the one who asked (four eyes, checked here again). The amount, the threshold
--     and who may ask or approve are PROPOSED DEFAULTS pending the founder's answer to Q8-5: the threshold is 0 unless
--     configured, so every refund needs a second person.
--   - One open refund per payment; never more than what is left of it. An approved refund moves the payment to
--     `refund-pending`; the provider's webhook (`refund.succeeded`, `refund.failed`) settles it: `refunded` or
--     `partially-refunded` with a receipt, or back where it was. The webhook is checked like a payment's: once per event
--     id, the amount and currency must be the refund's.
--   - A second charge stays marked as one (`second_charge`) through its refund, so that its refund does not count as
--     the fee's payment (P8-AC1: exactly one payment per fee).
-- Locks in the order of migration 1766707200000: a key (an advisory lock), the case's fee (an advisory lock), the
-- intent's row, then the refund's row, then the institution's receipt book.

-- A second charge of a paid fee, owed back. Set when the intent became `duplicate`, kept through its refund.
ALTER TABLE payments.payment_intent ADD COLUMN second_charge boolean NOT NULL DEFAULT false;
UPDATE payments.payment_intent SET second_charge = true WHERE state = 'duplicate';
ALTER TABLE payments.payment_intent ADD CONSTRAINT payment_intent_second_charge
  CHECK (state <> 'duplicate' OR second_charge),
  ADD CONSTRAINT payment_intent_second_charge_state
  CHECK (NOT second_charge OR state IN ('duplicate', 'refund-pending', 'refunded', 'partially-refunded'));
-- What the provider has given back so far.
ALTER TABLE payments.payment_intent ADD COLUMN refunded_amount bigint NOT NULL DEFAULT 0;
ALTER TABLE payments.payment_intent ADD CONSTRAINT payment_intent_refunded_amount CHECK (refunded_amount BETWEEN 0 AND amount),
  ADD CONSTRAINT payment_intent_refunded_state CHECK (CASE state
    WHEN 'refunded' THEN refunded_amount = amount
    WHEN 'partially-refunded' THEN refunded_amount BETWEEN 1 AND amount - 1
    WHEN 'refund-pending' THEN refunded_amount < amount
    ELSE refunded_amount = 0 END);
COMMENT ON COLUMN payments.payment_intent.second_charge IS 'A second charge of a fee already paid by another intent: owed back. Not the fee''s payment, whatever its refund state.';
COMMENT ON COLUMN payments.payment_intent.refunded_amount IS 'The sum of this payment''s refunds that succeeded at the provider.';
-- P8-AC1: exactly one payment per fee; a second charge, refunded or not, is not one.
DROP INDEX payments.payment_intent_paid_once;
CREATE UNIQUE INDEX payment_intent_paid_once ON payments.payment_intent (case_id, fee_code)
  WHERE state IN ('succeeded', 'refund-pending', 'refunded', 'partially-refunded') AND NOT second_charge;

-- P8-F3. A refund of one payment, started by the institution.
CREATE TABLE payments.refund (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reference            text NOT NULL UNIQUE CHECK (reference ~ '^RFD-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$'),
  intent_id            uuid NOT NULL REFERENCES payments.payment_intent (id),
  tenant_id            uuid NOT NULL,
  case_id              uuid NOT NULL,
  amount               bigint NOT NULL CHECK (amount BETWEEN 1 AND 10000000),
  currency             text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  -- A code, not free text: no personal data in a refund.
  reason               text NOT NULL CHECK (reason IN ('second-charge', 'institution-decision')),
  state                text NOT NULL CHECK (state IN ('awaiting-approval', 'approved', 'pending', 'succeeded', 'failed', 'rejected')),
  needs_approval       boolean NOT NULL,
  requested_by         uuid NOT NULL,
  requested_at         timestamptz NOT NULL,
  decided_by           uuid,
  decided_at           timestamptz,
  -- The provider's reference for the refund, from its answer (its webhook names CIVORA's refund id).
  provider_refund_ref  text CHECK (provider_refund_ref ~ '^[A-Za-z0-9_-]{1,128}$' AND provider_refund_ref !~ '^[0-9]{13,19}$'),
  settled_at           timestamptz,
  idempotency_key      uuid NOT NULL,
  request_digest       text NOT NULL CHECK (request_digest ~ '^[0-9a-f]{64}$'),
  version              integer NOT NULL DEFAULT 1,
  updated_at           timestamptz NOT NULL,
  CONSTRAINT refund_key_once UNIQUE (requested_by, idempotency_key),
  -- Four eyes: the person who approves or rejects is never the person who asked.
  CONSTRAINT refund_four_eyes CHECK (decided_by IS NULL OR decided_by <> requested_by),
  CHECK ((decided_by IS NULL) = (decided_at IS NULL)),
  CHECK (needs_approval OR decided_by IS NULL),
  CHECK (state NOT IN ('awaiting-approval', 'rejected') OR needs_approval),
  CHECK (state <> 'awaiting-approval' OR decided_by IS NULL),
  CHECK (state = 'awaiting-approval' OR NOT needs_approval OR decided_by IS NOT NULL),
  CHECK (state <> 'pending' OR provider_refund_ref IS NOT NULL),
  CHECK ((state IN ('succeeded', 'failed')) = (settled_at IS NOT NULL))
);
COMMENT ON TABLE payments.refund IS 'P8-F3. A refund of one payment, started by institution staff; above the institution''s threshold, approved by a second member of staff (Q8-5: proposed defaults). Simulated provider only (P8-DEC1 (a)).';
COMMENT ON COLUMN payments.refund.case_id IS 'The intent''s case, by reference (ADR-001); copied so that staff access is checked on the case the API authorised.';
CREATE UNIQUE INDEX refund_one_open ON payments.refund (intent_id) WHERE state IN ('awaiting-approval', 'approved', 'pending');
CREATE UNIQUE INDEX refund_provider_ref ON payments.refund (provider_refund_ref) WHERE provider_refund_ref IS NOT NULL;
CREATE INDEX ON payments.refund (intent_id, requested_at);
CREATE INDEX ON payments.refund (tenant_id, state) WHERE state = 'approved';

-- History and outbox: refund events, on their payment's history.
ALTER TABLE payments.payment_event ADD COLUMN refund_id uuid REFERENCES payments.refund (id);
ALTER TABLE payments.payment_event DROP CONSTRAINT payment_event_kind_check,
  ADD CONSTRAINT payment_event_kind_check CHECK (kind IN ('created', 'sent-to-provider', 'expired', 'succeeded', 'failed', 'cancelled', 'duplicate',
                                                           'amount-mismatch', 'no-change', 'refund-requested', 'refund-approved',
                                                           'refund-rejected', 'refund-sent', 'refund-succeeded', 'refund-failed')),
  ADD CONSTRAINT payment_event_refund CHECK (kind NOT LIKE 'refund-%' OR refund_id IS NOT NULL);
ALTER TABLE payments.outbox DROP CONSTRAINT outbox_event_type_check,
  ADD CONSTRAINT outbox_event_type_check CHECK (event_type IN ('payment.created', 'payment.sent-to-provider', 'payment.expired', 'payment.succeeded',
                                                                'payment.failed', 'payment.cancelled', 'payment.duplicate', 'payment.amount-mismatch',
                                                                'payment.refund-requested', 'payment.refund-approved', 'payment.refund-rejected',
                                                                'payment.refund-sent', 'payment.refund-succeeded', 'payment.refund-failed'));

-- P8-F2, P8-DB3. Receipts: numbered without gaps per institution, append-only.
CREATE TABLE payments.receipt_book (
  tenant_id    uuid PRIMARY KEY,
  last_number  bigint NOT NULL CHECK (last_number >= 1)
);
COMMENT ON TABLE payments.receipt_book IS 'The last receipt number of each institution. Taken in the transaction that writes the receipt: a rolled-back payment takes no number.';
CREATE TABLE payments.receipt (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL,
  number            bigint NOT NULL CHECK (number >= 1),
  kind              text NOT NULL CHECK (kind IN ('payment', 'refund')),
  intent_id         uuid NOT NULL REFERENCES payments.payment_intent (id),
  refund_id         uuid REFERENCES payments.refund (id),
  refers_to         uuid REFERENCES payments.receipt (id),
  -- What the receipt says, copied when it is written: it never changes afterwards.
  intent_reference  text NOT NULL,
  refund_reference  text,
  payer_id          uuid NOT NULL,
  case_id           uuid NOT NULL,
  office_id         uuid,
  case_type         text NOT NULL,
  fee_code          text NOT NULL,
  amount            bigint NOT NULL CHECK (amount BETWEEN 1 AND 10000000),
  currency          text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  provider          text NOT NULL,
  provider_ref      text NOT NULL,
  mode              text NOT NULL CHECK (mode IN ('simulated', 'sandbox', 'production')),
  second_charge     boolean NOT NULL,
  -- When the money moved: the payment applied, or the refund confirmed.
  moved_at          timestamptz NOT NULL,
  issued_at         timestamptz NOT NULL,
  CONSTRAINT receipt_number_once UNIQUE (tenant_id, number),
  CHECK ((kind = 'refund') = (refund_id IS NOT NULL)),
  CHECK ((kind = 'refund') = (refers_to IS NOT NULL)),
  CHECK ((kind = 'refund') = (refund_reference IS NOT NULL))
);
COMMENT ON TABLE payments.receipt IS 'P8-F2, P8-DB3. One receipt per charge (a payment or a second charge) and per refund that succeeded. Numbered without gaps per institution; append-only. Legal value pending counsel (Q8-4): a prototype.';
CREATE UNIQUE INDEX receipt_one_per_payment ON payments.receipt (intent_id) WHERE kind = 'payment';
CREATE UNIQUE INDEX receipt_one_per_refund ON payments.receipt (refund_id) WHERE kind = 'refund';
CREATE INDEX ON payments.receipt (payer_id, issued_at DESC);
CREATE TRIGGER receipt_append_only BEFORE UPDATE OR DELETE ON payments.receipt FOR EACH ROW EXECUTE FUNCTION payments.refuse_change();
CREATE TRIGGER receipt_no_truncate BEFORE TRUNCATE ON payments.receipt FOR EACH STATEMENT EXECUTE FUNCTION payments.refuse_change();

ALTER TABLE payments.refund       ENABLE ROW LEVEL SECURITY;
ALTER TABLE payments.receipt      ENABLE ROW LEVEL SECURITY;
ALTER TABLE payments.receipt_book ENABLE ROW LEVEL SECURITY;
-- A refund follows its payment: its payer, or staff of its institution for the case the API authorised.
CREATE POLICY refund_visible ON payments.refund FOR SELECT
  USING (EXISTS (SELECT 1 FROM payments.payment_intent i WHERE i.id = intent_id));
CREATE POLICY receipt_visible ON payments.receipt FOR SELECT USING (
  payments.current_tenant() IS NULL AND payer_id = payments.current_person());
CREATE POLICY receipt_visible_to_staff ON payments.receipt FOR SELECT USING (
  payments.current_tenant() IS NOT NULL AND payments.current_person() IS NOT NULL
  AND tenant_id = payments.current_tenant() AND case_id = payments.authorised_case());
-- No policy on the receipt book: only issue_receipt writes it.

-- The next receipt of the institution, for a charge (p_refund null) or a refund that succeeded. The caller holds the
-- fee's lock and the intent's row (and the refund's).
CREATE FUNCTION payments.issue_receipt(p_i payments.payment_intent, p_refund payments.refund, p_at timestamptz) RETURNS uuid
  LANGUAGE plpgsql SET search_path = pg_catalog, payments AS $$
DECLARE
  v_n    bigint;
  v_id   uuid;
  v_paid uuid;
BEGIN
  IF (p_refund).id IS NOT NULL THEN
    SELECT r.id INTO v_paid FROM receipt r WHERE r.intent_id = p_i.id AND r.kind = 'payment';
    IF NOT FOUND THEN
      RAISE EXCEPTION 'a refund''s receipt refers to its payment''s receipt' USING ERRCODE = '55000';
    END IF;
  END IF;
  INSERT INTO receipt_book AS b (tenant_id, last_number) VALUES (p_i.tenant_id, 1)
  ON CONFLICT (tenant_id) DO UPDATE SET last_number = b.last_number + 1
  RETURNING b.last_number INTO v_n;
  INSERT INTO receipt (tenant_id, number, kind, intent_id, refund_id, refers_to, intent_reference, refund_reference, payer_id, case_id,
                       office_id, case_type, fee_code, amount, currency, provider, provider_ref, mode, second_charge, moved_at, issued_at)
  VALUES (p_i.tenant_id, v_n, CASE WHEN (p_refund).id IS NULL THEN 'payment' ELSE 'refund' END, p_i.id, (p_refund).id, v_paid,
          p_i.reference, (p_refund).reference, p_i.payer_id, p_i.case_id, p_i.office_id, p_i.case_type, p_i.fee_code,
          coalesce((p_refund).amount, p_i.amount), p_i.currency, p_i.provider, p_i.provider_ref, p_i.mode, p_i.second_charge,
          CASE WHEN (p_refund).id IS NULL THEN p_i.paid_at ELSE p_at END, p_at)
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;

-- A refund's event on its payment's history, and its outbox entry (unless it changed nothing).
CREATE FUNCTION payments.log_refund(p_i payments.payment_intent, p_r payments.refund, p_at timestamptz, p_kind text, p_source text,
    p_actor uuid, p_provider text, p_event_id text, p_amount bigint, p_currency text, p_provider_at timestamptz) RETURNS void
  LANGUAGE plpgsql SET search_path = pg_catalog, payments AS $$
DECLARE
  v_seq integer := next_seq(p_i.id);
BEGIN
  INSERT INTO payment_event (intent_id, seq, at, kind, source, actor_id, provider, provider_event_id, amount, currency, state, provider_at,
                             refund_id)
  VALUES (p_i.id, v_seq, p_at, p_kind, p_source, p_actor, p_provider, p_event_id, coalesce(p_amount, p_r.amount),
          coalesce(p_currency, p_r.currency), p_i.state, p_provider_at, p_r.id);
  IF p_kind <> 'no-change' THEN
    INSERT INTO outbox (event_type, intent_id, seq, payload)
    VALUES ('payment.' || p_kind, p_i.id, v_seq, jsonb_strip_nulls(jsonb_build_object(
      'intentId', p_i.id, 'reference', p_i.reference, 'tenantId', p_i.tenant_id, 'officeId', p_i.office_id,
      'caseId', p_i.case_id, 'payerId', p_i.payer_id, 'feeCode', p_i.fee_code, 'amount', p_i.amount,
      'currency', p_i.currency, 'state', p_i.state, 'at', utc_text(p_at), 'seq', v_seq, 'source', p_source,
      'refundId', p_r.id, 'refundReference', p_r.reference, 'refundAmount', p_r.amount, 'refundState', p_r.state,
      'refundReason', p_r.reason, 'secondCharge', p_i.second_charge,
      'reportedAmount', CASE WHEN p_kind = 'amount-mismatch' THEN p_amount END,
      'reportedCurrency', CASE WHEN p_kind = 'amount-mismatch' THEN p_currency END)));
  END IF;
END $$;

-- Where a payment goes back to when its refund fails or is rejected after approval.
CREATE FUNCTION payments.settled_state(p_i payments.payment_intent) RETURNS text LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT CASE WHEN p_i.refunded_amount = p_i.amount THEN 'refunded'
              WHEN p_i.refunded_amount > 0 THEN 'partially-refunded'
              WHEN p_i.second_charge THEN 'duplicate'
              ELSE 'succeeded' END
$$;


-- P8-F3. A member of staff starts a refund of one payment of the case the API authorised (Cedar `payment:refund`, then
-- `app.payments_case`). Above `p_approval_above` (the institution's threshold, from configuration: a PROPOSED DEFAULT of
-- 0 pending Q8-5) it waits for a second member of staff; otherwise it is approved now and the payment is
-- `refund-pending`. Returns the refund, whether it was made now (false: the same key and request were seen before), and
-- its state. SQLSTATEs: 42501 not staff; 42704 no such payment for this caller; P8001 the key was used with another
-- request (422); P8005 a refund of this payment is already open (409); P8006 above what is left of the payment (422);
-- 55000 not a payment the provider charged (409); 22023 a bad request, or a reason that does not fit the payment.
CREATE FUNCTION payments.request_refund(p_intent uuid, p_amount bigint, p_reason text, p_key uuid, p_digest text, p_approval_above bigint)
  RETURNS TABLE (id uuid, created boolean, state text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, payments AS $$
DECLARE
  v_person uuid := current_person();
  v_tenant uuid := current_tenant();
  v_i      payment_intent;
  v_r      refund;
  v_ref    text;
  v_at     timestamptz;
BEGIN
  IF v_person IS NULL OR v_tenant IS NULL THEN
    RAISE EXCEPTION 'a refund is started by staff of the institution' USING ERRCODE = '42501';
  END IF;
  IF p_intent IS NULL OR p_key IS NULL OR p_digest IS NULL OR p_reason IS NULL OR p_reason NOT IN ('second-charge', 'institution-decision')
     OR p_amount IS NULL OR p_amount NOT BETWEEN 1 AND 10000000 OR p_approval_above IS NULL OR p_approval_above < 0 THEN
    RAISE EXCEPTION 'the payment, the amount, the reason, the idempotency key and the request digest are required' USING ERRCODE = '22023';
  END IF;
  -- The key first: two requests with the same key wait for each other, then the second finds the first's refund.
  PERFORM pg_advisory_xact_lock(hashtextextended('payments:refund-key:' || v_person::text || ':' || p_key::text, 0));
  SELECT * INTO v_r FROM refund r WHERE r.requested_by = v_person AND r.idempotency_key = p_key;
  IF FOUND THEN
    IF v_r.request_digest <> p_digest THEN
      RAISE EXCEPTION 'this Idempotency-Key was used with another request' USING ERRCODE = 'P8001';
    END IF;
    RETURN QUERY SELECT v_r.id, false, v_r.state;
    RETURN;
  END IF;
  -- The payment as this member of staff may see it: their institution, the case the API authorised.
  SELECT * INTO v_i FROM payment_intent i WHERE i.id = p_intent AND i.tenant_id = v_tenant AND i.case_id = authorised_case();
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no such payment' USING ERRCODE = '42704';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('payments:fee:' || v_i.case_id::text || ':' || v_i.fee_code, 0));
  SELECT * INTO v_i FROM payment_intent i WHERE i.id = p_intent FOR UPDATE;
  IF EXISTS (SELECT 1 FROM refund r WHERE r.intent_id = v_i.id AND r.state IN ('awaiting-approval', 'approved', 'pending')) THEN
    RAISE EXCEPTION 'a refund of this payment is already open' USING ERRCODE = 'P8005';
  END IF;
  IF v_i.state NOT IN ('succeeded', 'duplicate', 'partially-refunded') THEN
    RAISE EXCEPTION 'only a payment the provider charged, and not wholly refunded, is refunded' USING ERRCODE = '55000';
  END IF;
  IF (p_reason = 'second-charge') <> v_i.second_charge THEN
    RAISE EXCEPTION 'a second charge is refunded as a second charge; the fee''s payment as the institution''s decision' USING ERRCODE = '22023';
  END IF;
  IF p_amount > v_i.amount - v_i.refunded_amount THEN
    RAISE EXCEPTION 'the refund is above what is left of the payment' USING ERRCODE = 'P8006';
  END IF;
  LOOP
    v_ref := 'RFD-' || regexp_replace(upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 12)), '^(.{4})(.{4})(.{4})$', '\1-\2-\3');
    EXIT WHEN NOT EXISTS (SELECT 1 FROM refund r WHERE r.reference = v_ref);
  END LOOP;
  v_at := clock_timestamp();
  INSERT INTO refund (reference, intent_id, tenant_id, case_id, amount, currency, reason, state, needs_approval, requested_by, requested_at,
                      idempotency_key, request_digest, updated_at)
  VALUES (v_ref, v_i.id, v_i.tenant_id, v_i.case_id, p_amount, v_i.currency, p_reason,
          CASE WHEN p_amount > p_approval_above THEN 'awaiting-approval' ELSE 'approved' END, p_amount > p_approval_above, v_person, v_at,
          p_key, p_digest, v_at)
  RETURNING * INTO v_r;
  IF v_r.state = 'approved' THEN
    UPDATE payment_intent i SET state = 'refund-pending', version = i.version + 1, updated_at = v_at WHERE i.id = v_i.id RETURNING * INTO v_i;
  END IF;
  PERFORM log_refund(v_i, v_r, v_at, 'refund-requested', 'staff', v_person, NULL, NULL, NULL, NULL, NULL);
  RETURN QUERY SELECT v_r.id, true, v_r.state;
END $$;

-- P8-F3. A second member of staff approves or rejects a refund that awaits approval (Cedar `payment:refund-approve`,
-- policy FWP2; then `app.payments_case`). Never the person who asked: 42501 here too (four eyes), and the table's
-- constraint refund_four_eyes. Approved: the payment is `refund-pending` and the API sends the refund to the provider.
-- SQLSTATEs: 42501, 42704 no such refund for this caller, 55000 not awaiting approval (already decided).
CREATE FUNCTION payments.decide_refund(p_refund uuid, p_approve boolean)
  RETURNS TABLE (state text, version integer)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, payments AS $$
DECLARE
  v_person uuid := current_person();
  v_tenant uuid := current_tenant();
  v_i      payment_intent;
  v_r      refund;
  v_at     timestamptz;
BEGIN
  IF v_person IS NULL OR v_tenant IS NULL THEN
    RAISE EXCEPTION 'a refund is approved by staff of the institution' USING ERRCODE = '42501';
  END IF;
  IF p_refund IS NULL OR p_approve IS NULL THEN
    RAISE EXCEPTION 'the refund and the decision are required' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_r FROM refund r WHERE r.id = p_refund AND r.tenant_id = v_tenant AND r.case_id = authorised_case();
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no such refund' USING ERRCODE = '42704';
  END IF;
  SELECT * INTO v_i FROM payment_intent i WHERE i.id = v_r.intent_id;
  PERFORM pg_advisory_xact_lock(hashtextextended('payments:fee:' || v_i.case_id::text || ':' || v_i.fee_code, 0));
  SELECT * INTO v_i FROM payment_intent i WHERE i.id = v_r.intent_id FOR UPDATE;
  SELECT * INTO v_r FROM refund r WHERE r.id = p_refund FOR UPDATE;
  IF v_r.state <> 'awaiting-approval' THEN
    RAISE EXCEPTION 'this refund is not awaiting approval' USING ERRCODE = '55000';
  END IF;
  IF v_r.requested_by = v_person THEN
    RAISE EXCEPTION 'the person who asked for a refund does not approve it (four eyes)' USING ERRCODE = '42501';
  END IF;
  v_at := clock_timestamp();
  IF p_approve THEN
    -- One open refund per payment: nothing else moved the payment while this one waited.
    IF v_i.state NOT IN ('succeeded', 'duplicate', 'partially-refunded') OR v_r.amount > v_i.amount - v_i.refunded_amount THEN
      RAISE EXCEPTION 'the payment can no longer be refunded by this amount' USING ERRCODE = '55000';
    END IF;
    UPDATE refund r SET state = 'approved', decided_by = v_person, decided_at = v_at, version = r.version + 1, updated_at = v_at
     WHERE r.id = v_r.id RETURNING * INTO v_r;
    UPDATE payment_intent i SET state = 'refund-pending', version = i.version + 1, updated_at = v_at WHERE i.id = v_i.id RETURNING * INTO v_i;
    PERFORM log_refund(v_i, v_r, v_at, 'refund-approved', 'staff', v_person, NULL, NULL, NULL, NULL, NULL);
  ELSE
    UPDATE refund r SET state = 'rejected', decided_by = v_person, decided_at = v_at, version = r.version + 1, updated_at = v_at
     WHERE r.id = v_r.id RETURNING * INTO v_r;
    PERFORM log_refund(v_i, v_r, v_at, 'refund-rejected', 'staff', v_person, NULL, NULL, NULL, NULL, NULL);
  END IF;
  RETURN QUERY SELECT v_r.state, v_r.version;
END $$;

-- The approved refunds the API has to send to the provider (`p_refund`: only that one). For the system, never for a
-- person (42501): the API sends a refund after the transaction that approved it, and again if that failed.
CREATE FUNCTION payments.refunds_to_send(p_refund uuid, p_limit integer)
  RETURNS TABLE (refund uuid, intent uuid, provider text, provider_ref text, amount bigint, currency text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, payments AS $$
BEGIN
  IF current_person() IS NOT NULL OR current_tenant() IS NOT NULL THEN
    RAISE EXCEPTION 'a refund is sent by the system' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT r.id, i.id, i.provider, i.provider_ref, r.amount, r.currency
    FROM refund r JOIN payment_intent i ON i.id = r.intent_id
   WHERE r.state = 'approved' AND (p_refund IS NULL OR r.id = p_refund)
   ORDER BY r.updated_at, r.id LIMIT least(greatest(coalesce(p_limit, 1), 1), 100);
END $$;

-- The provider took the refund (its answer to the API): `pending` until its webhook. The webhook may come first: then
-- only its reference is recorded. For the system (42501). Returns sent, recorded or no-change.
CREATE FUNCTION payments.refund_sent(p_refund uuid, p_provider_refund_ref text)
  RETURNS TABLE (outcome text, refund_state text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, payments AS $$
DECLARE
  v_i  payment_intent;
  v_r  refund;
  v_at timestamptz;
BEGIN
  IF current_person() IS NOT NULL OR current_tenant() IS NOT NULL THEN
    RAISE EXCEPTION 'a refund is sent by the system' USING ERRCODE = '42501';
  END IF;
  IF p_refund IS NULL OR p_provider_refund_ref IS NULL OR p_provider_refund_ref !~ '^[A-Za-z0-9_-]{1,128}$'
     OR p_provider_refund_ref ~ '^[0-9]{13,19}$' THEN
    RAISE EXCEPTION 'not a provider''s refund reference' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_r FROM refund r WHERE r.id = p_refund;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no such refund' USING ERRCODE = '42704';
  END IF;
  SELECT * INTO v_i FROM payment_intent i WHERE i.id = v_r.intent_id;
  PERFORM pg_advisory_xact_lock(hashtextextended('payments:fee:' || v_i.case_id::text || ':' || v_i.fee_code, 0));
  SELECT * INTO v_i FROM payment_intent i WHERE i.id = v_r.intent_id FOR UPDATE;
  SELECT * INTO v_r FROM refund r WHERE r.id = p_refund FOR UPDATE;
  IF v_r.provider_refund_ref IS NOT NULL AND v_r.provider_refund_ref <> p_provider_refund_ref THEN
    RAISE EXCEPTION 'the provider gave another reference for this refund' USING ERRCODE = '22023';
  END IF;
  v_at := clock_timestamp();
  IF v_r.state = 'approved' THEN
    UPDATE refund r SET state = 'pending', provider_refund_ref = p_provider_refund_ref, version = r.version + 1, updated_at = v_at
     WHERE r.id = v_r.id RETURNING * INTO v_r;
    PERFORM log_refund(v_i, v_r, v_at, 'refund-sent', 'system', NULL, NULL, NULL, NULL, NULL, NULL);
    RETURN QUERY SELECT 'sent'::text, v_r.state;
    RETURN;
  END IF;
  IF v_r.state IN ('succeeded', 'failed') AND v_r.provider_refund_ref IS NULL THEN
    UPDATE refund r SET provider_refund_ref = p_provider_refund_ref, version = r.version + 1, updated_at = v_at
     WHERE r.id = v_r.id RETURNING * INTO v_r;
    RETURN QUERY SELECT 'recorded'::text, v_r.state;
    RETURN;
  END IF;
  RETURN QUERY SELECT 'no-change'::text, v_r.state;
END $$;

-- P8-A3 for refunds. Applies one verified provider event `refund.succeeded` or `refund.failed`, which names the intent
-- and CIVORA's refund id. Returns what happened:
--   applied          succeeded: the payment is `refunded` or `partially-refunded`, with a refund receipt; failed: the
--                    payment is back where it was
--   no-change        recorded; the refund was already settled
--   amount-mismatch  recorded and refused: not the refund's amount or currency (P8-SEC3); alerted on
--   duplicate-event  this provider's event id was applied before: nothing done (P8-A4)
--   unknown-refund   no refund of this provider's payment with this id that was sent: nothing recorded; alerted on
-- For the provider, never for a person (42501). 22023: not a refund event.
CREATE FUNCTION payments.apply_refund_event(p_provider text, p_event_id text, p_kind text, p_intent uuid, p_refund uuid, p_provider_ref text,
    p_amount bigint, p_currency text, p_provider_at timestamptz)
  RETURNS TABLE (outcome text, refund uuid, refund_state text, intent_state text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, payments AS $$
DECLARE
  v_i  payment_intent;
  v_r  refund;
  v_at timestamptz;
BEGIN
  IF current_person() IS NOT NULL OR current_tenant() IS NOT NULL THEN
    RAISE EXCEPTION 'a provider''s event is applied for the provider, not for a person' USING ERRCODE = '42501';
  END IF;
  IF p_kind IS NULL OR p_kind NOT IN ('refund.succeeded', 'refund.failed') THEN
    RAISE EXCEPTION 'not a refund event' USING ERRCODE = '22023';
  END IF;
  IF p_provider IS NULL OR p_provider !~ '^[a-z][a-z0-9-]{1,31}$' OR p_intent IS NULL OR p_refund IS NULL OR p_provider_at IS NULL
     OR p_event_id IS NULL OR p_event_id !~ '^[A-Za-z0-9_-]{1,128}$' OR p_event_id ~ '^[0-9]{13,19}$'
     OR p_provider_ref IS NULL OR p_provider_ref !~ '^[A-Za-z0-9_-]{1,128}$' OR p_provider_ref ~ '^[0-9]{13,19}$'
     OR p_amount IS NULL OR p_amount NOT BETWEEN 1 AND 10000000 OR p_currency IS NULL OR p_currency !~ '^[A-Z]{3}$' THEN
    RAISE EXCEPTION 'not a provider event' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_r FROM refund r WHERE r.id = p_refund;
  IF NOT FOUND OR v_r.intent_id <> p_intent THEN
    RETURN QUERY SELECT 'unknown-refund'::text, NULL::uuid, NULL::text, NULL::text;
    RETURN;
  END IF;
  SELECT * INTO v_i FROM payment_intent i WHERE i.id = p_intent;
  IF v_i.provider <> p_provider OR v_i.provider_ref IS DISTINCT FROM p_provider_ref THEN
    RETURN QUERY SELECT 'unknown-refund'::text, NULL::uuid, NULL::text, NULL::text;
    RETURN;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('payments:fee:' || v_i.case_id::text || ':' || v_i.fee_code, 0));
  SELECT * INTO v_i FROM payment_intent i WHERE i.id = p_intent FOR UPDATE;
  SELECT * INTO v_r FROM refund r WHERE r.id = p_refund FOR UPDATE;
  IF EXISTS (SELECT 1 FROM payment_event e WHERE e.provider = p_provider AND e.provider_event_id = p_event_id) THEN
    RETURN QUERY SELECT 'duplicate-event'::text, v_r.id, v_r.state, v_i.state;
    RETURN;
  END IF;
  -- Never sent (awaiting approval, or rejected): the provider cannot know of it.
  IF v_r.state IN ('awaiting-approval', 'rejected') THEN
    RETURN QUERY SELECT 'unknown-refund'::text, v_r.id, v_r.state, v_i.state;
    RETURN;
  END IF;
  v_at := clock_timestamp();
  IF p_amount <> v_r.amount OR p_currency <> v_r.currency THEN
    PERFORM log_refund(v_i, v_r, v_at, 'amount-mismatch', 'provider', NULL, p_provider, p_event_id, p_amount, p_currency, p_provider_at);
    RETURN QUERY SELECT 'amount-mismatch'::text, v_r.id, v_r.state, v_i.state;
    RETURN;
  END IF;
  IF v_r.state IN ('succeeded', 'failed') THEN
    PERFORM log_refund(v_i, v_r, v_at, 'no-change', 'provider', NULL, p_provider, p_event_id, p_amount, p_currency, p_provider_at);
    RETURN QUERY SELECT 'no-change'::text, v_r.id, v_r.state, v_i.state;
    RETURN;
  END IF;
  -- approved (the webhook came before the provider's answer reached the API) or pending.
  IF p_kind = 'refund.succeeded' THEN
    UPDATE refund r SET state = 'succeeded', settled_at = v_at, version = r.version + 1, updated_at = v_at WHERE r.id = v_r.id RETURNING * INTO v_r;
    UPDATE payment_intent i SET refunded_amount = i.refunded_amount + v_r.amount,
           state = CASE WHEN i.refunded_amount + v_r.amount = i.amount THEN 'refunded' ELSE 'partially-refunded' END,
           version = i.version + 1, updated_at = v_at
     WHERE i.id = v_i.id RETURNING * INTO v_i;
    PERFORM issue_receipt(v_i, v_r, v_at);
    PERFORM log_refund(v_i, v_r, v_at, 'refund-succeeded', 'provider', NULL, p_provider, p_event_id, p_amount, p_currency, p_provider_at);
  ELSE
    UPDATE refund r SET state = 'failed', settled_at = v_at, version = r.version + 1, updated_at = v_at WHERE r.id = v_r.id RETURNING * INTO v_r;
    UPDATE payment_intent i SET state = settled_state(i), version = i.version + 1, updated_at = v_at WHERE i.id = v_i.id RETURNING * INTO v_i;
    PERFORM log_refund(v_i, v_r, v_at, 'refund-failed', 'provider', NULL, p_provider, p_event_id, p_amount, p_currency, p_provider_at);
  END IF;
  RETURN QUERY SELECT 'applied'::text, v_r.id, v_r.state, v_i.state;
END $$;

-- The case of a payment, a refund or a receipt of the caller's institution, for the API to ask the cases module where
-- the case is held and Cedar whether this member of staff may act on it (and, for a refund, who asked: policy FWP2).
-- Nothing else is returned: the rows are read after the API authorised the case. 42501 if not staff.
CREATE FUNCTION payments.staff_case_of(p_kind text, p_id uuid)
  RETURNS TABLE (case_id uuid, requested_by uuid)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, payments AS $$
DECLARE
  v_tenant uuid := current_tenant();
BEGIN
  IF current_person() IS NULL OR v_tenant IS NULL THEN
    RAISE EXCEPTION 'for staff of an institution' USING ERRCODE = '42501';
  END IF;
  IF p_kind = 'intent' THEN
    RETURN QUERY SELECT i.case_id, NULL::uuid FROM payment_intent i WHERE i.id = p_id AND i.tenant_id = v_tenant;
  ELSIF p_kind = 'refund' THEN
    RETURN QUERY SELECT r.case_id, r.requested_by FROM refund r WHERE r.id = p_id AND r.tenant_id = v_tenant;
  ELSIF p_kind = 'receipt' THEN
    RETURN QUERY SELECT r.case_id, NULL::uuid FROM receipt r WHERE r.id = p_id AND r.tenant_id = v_tenant;
  ELSE
    RAISE EXCEPTION 'a payment, a refund or a receipt' USING ERRCODE = '22023';
  END IF;
END $$;

-- The provider refused the refund (its answer to the API, for example above what is left at the provider): `failed`,
-- and the payment back where it was. For the system (42501). Returns refused or no-change.
CREATE FUNCTION payments.refund_refused(p_refund uuid)
  RETURNS TABLE (outcome text, refund_state text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, payments AS $$
DECLARE
  v_i  payment_intent;
  v_r  refund;
  v_at timestamptz;
BEGIN
  IF current_person() IS NOT NULL OR current_tenant() IS NOT NULL THEN
    RAISE EXCEPTION 'a refund is sent by the system' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_r FROM refund r WHERE r.id = p_refund;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no such refund' USING ERRCODE = '42704';
  END IF;
  SELECT * INTO v_i FROM payment_intent i WHERE i.id = v_r.intent_id;
  PERFORM pg_advisory_xact_lock(hashtextextended('payments:fee:' || v_i.case_id::text || ':' || v_i.fee_code, 0));
  SELECT * INTO v_i FROM payment_intent i WHERE i.id = v_r.intent_id FOR UPDATE;
  SELECT * INTO v_r FROM refund r WHERE r.id = p_refund FOR UPDATE;
  IF v_r.state <> 'approved' THEN
    RETURN QUERY SELECT 'no-change'::text, v_r.state;
    RETURN;
  END IF;
  v_at := clock_timestamp();
  UPDATE refund r SET state = 'failed', settled_at = v_at, version = r.version + 1, updated_at = v_at WHERE r.id = v_r.id RETURNING * INTO v_r;
  UPDATE payment_intent i SET state = settled_state(i), version = i.version + 1, updated_at = v_at WHERE i.id = v_i.id RETURNING * INTO v_i;
  PERFORM log_refund(v_i, v_r, v_at, 'refund-failed', 'system', NULL, NULL, NULL, NULL, NULL, NULL);
  RETURN QUERY SELECT 'refused'::text, v_r.state;
END $$;

-- The week-3 functions, with receipts and second charges.
CREATE OR REPLACE FUNCTION payments.settle_success(p_i payments.payment_intent, p_provider_ref text, p_at timestamptz, p_source text, p_provider text,
    p_event_id text, p_amount bigint, p_currency text, p_provider_at timestamptz)
  RETURNS TABLE (outcome text, intent_state text, cancelled uuid[])
  LANGUAGE plpgsql SET search_path = pg_catalog, payments AS $$
DECLARE
  v_i    payment_intent := p_i;
  v_o    payment_intent;
  v_gone uuid[] := '{}';
  v_rc   uuid;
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
              AND o.state IN ('succeeded', 'refund-pending', 'refunded', 'partially-refunded') AND NOT o.second_charge) THEN
    -- Week 4: a second charge stays one through its refund, and gets its receipt (money the institution holds).
    UPDATE payment_intent i SET state = 'duplicate', second_charge = true, provider_ref = p_provider_ref, paid_at = p_at, version = i.version + 1,
           updated_at = p_at
     WHERE i.id = v_i.id RETURNING * INTO v_i;
    v_rc := issue_receipt(v_i, NULL, p_at);
    PERFORM log_provider_event(v_i, p_at, 'duplicate', p_source, p_provider, p_event_id, p_amount, p_currency, p_provider_at);
    RETURN QUERY SELECT 'duplicate-payment'::text, v_i.state, v_gone;
    RETURN;
  END IF;
  UPDATE payment_intent i SET state = 'succeeded', provider_ref = p_provider_ref, paid_at = p_at, version = i.version + 1, updated_at = p_at
   WHERE i.id = v_i.id RETURNING * INTO v_i;
  -- Week 4 (P8-F2): the receipt, in the same transaction as the payment it records.
  v_rc := issue_receipt(v_i, NULL, p_at);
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

-- Week 3's create_intent, except that a second charge (refunded or not) is not the fee's payment.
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
              AND i.state IN ('succeeded', 'refund-pending', 'refunded', 'partially-refunded') AND NOT i.second_charge) THEN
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

-- Every charge made before this migration gets its receipt, in the order the money moved.
DO $$
DECLARE
  v payments.payment_intent;
BEGIN
  FOR v IN SELECT * FROM payments.payment_intent i WHERE i.state IN ('succeeded', 'duplicate') ORDER BY i.tenant_id, i.paid_at, i.id LOOP
    PERFORM payments.issue_receipt(v, NULL, clock_timestamp());
  END LOOP;
END $$;

REVOKE ALL ON FUNCTION payments.issue_receipt(payments.payment_intent, payments.refund, timestamptz),
  payments.log_refund(payments.payment_intent, payments.refund, timestamptz, text, text, uuid, text, text, bigint, text, timestamptz),
  payments.settled_state(payments.payment_intent),
  payments.request_refund(uuid, bigint, text, uuid, text, bigint), payments.decide_refund(uuid, boolean),
  payments.refunds_to_send(uuid, integer), payments.refund_sent(uuid, text), payments.refund_refused(uuid),
  payments.apply_refund_event(text, text, text, uuid, uuid, text, bigint, text, timestamptz), payments.staff_case_of(text, uuid) FROM PUBLIC;
GRANT SELECT ON payments.refund, payments.receipt TO civora_core_app;
GRANT EXECUTE ON FUNCTION payments.request_refund(uuid, bigint, text, uuid, text, bigint), payments.decide_refund(uuid, boolean),
  payments.refunds_to_send(uuid, integer), payments.refund_sent(uuid, text), payments.refund_refused(uuid),
  payments.apply_refund_event(text, text, text, uuid, uuid, text, bigint, text, timestamptz), payments.staff_case_of(text, uuid) TO civora_core_app;

-- Down Migration
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM payments.refund) OR EXISTS (SELECT 1 FROM payments.receipt) THEN
    RAISE EXCEPTION 'receipts or refunds exist; going below Phase 8 week 4 would lose them' USING ERRCODE = '55000';
  END IF;
END $$;
DROP FUNCTION payments.staff_case_of(text, uuid);
DROP FUNCTION payments.apply_refund_event(text, text, text, uuid, uuid, text, bigint, text, timestamptz);
DROP FUNCTION payments.refund_refused(uuid);
DROP FUNCTION payments.refund_sent(uuid, text);
DROP FUNCTION payments.refunds_to_send(uuid, integer);
DROP FUNCTION payments.decide_refund(uuid, boolean);
DROP FUNCTION payments.request_refund(uuid, bigint, text, uuid, text, bigint);
-- Back to the week-3 functions (migration 1766880000000).
CREATE OR REPLACE FUNCTION payments.settle_success(p_i payments.payment_intent, p_provider_ref text, p_at timestamptz, p_source text, p_provider text,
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

DROP FUNCTION payments.settled_state(payments.payment_intent);
DROP FUNCTION payments.log_refund(payments.payment_intent, payments.refund, timestamptz, text, text, uuid, text, text, bigint, text, timestamptz);
DROP FUNCTION payments.issue_receipt(payments.payment_intent, payments.refund, timestamptz);
DROP TABLE payments.receipt;
DROP TABLE payments.receipt_book;
ALTER TABLE payments.outbox DROP CONSTRAINT outbox_event_type_check,
  ADD CONSTRAINT outbox_event_type_check CHECK (event_type IN ('payment.created', 'payment.sent-to-provider', 'payment.expired', 'payment.succeeded',
                                                                'payment.failed', 'payment.cancelled', 'payment.duplicate', 'payment.amount-mismatch'));
ALTER TABLE payments.payment_event DROP CONSTRAINT payment_event_refund, DROP CONSTRAINT payment_event_kind_check,
  ADD CONSTRAINT payment_event_kind_check CHECK (kind IN ('created', 'sent-to-provider', 'expired', 'succeeded', 'failed', 'cancelled', 'duplicate',
                                                           'amount-mismatch', 'no-change'));
ALTER TABLE payments.payment_event DROP COLUMN refund_id;
DROP TABLE payments.refund;
DROP INDEX payments.payment_intent_paid_once;
CREATE UNIQUE INDEX payment_intent_paid_once ON payments.payment_intent (case_id, fee_code)
  WHERE state IN ('succeeded', 'refund-pending', 'refunded', 'partially-refunded');
ALTER TABLE payments.payment_intent DROP CONSTRAINT payment_intent_refunded_state, DROP CONSTRAINT payment_intent_refunded_amount,
  DROP COLUMN refunded_amount;
ALTER TABLE payments.payment_intent DROP CONSTRAINT payment_intent_second_charge_state, DROP CONSTRAINT payment_intent_second_charge,
  DROP COLUMN second_charge;
