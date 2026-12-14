-- Up Migration
-- Phase 8, week 5 (P8-D4, P8-O3, P8-DB4, P8-API4, P8-T3, P8-AC2; docs/phase-8/01 §6): CIVORA's record reconciled with the
-- provider's settlement. Built against a SIMULATED provider only (founder decision P8-DEC1 (a)): no money moves.
--   - A batch is one settlement file the provider gave for one institution (its merchant) and one day, matched with
--     CIVORA's record. Batches, their lines and their differences are written once (append-only). A day can be
--     reconciled again (a corrected file, or after a person settled a difference with the provider): another batch; the
--     latest of the day is the current one. The schedule reconciles each day once.
--   - A line is matched to an intent by the provider's reference, else by CIVORA's intent id (the provider's order
--     reference) when CIVORA has no provider reference for it (the answer to its creation was lost); a refund line to a
--     refund by CIVORA's refund id.
--   - CIVORA expects on a day the charges and refunds the provider made that day: the time of the provider's webhook
--     when one told CIVORA, else when CIVORA recorded them, in the provider's settlement time zone; except what the
--     current file of another day lists (a late line is matched there, and not also counted missing here).
--   - The kinds of difference are those of payments.reconciliation_difference. Two are settled here, because only the
--     provider's word was missing and it agrees with CIVORA's record (the same amount and currency): a charge of an
--     attempt CIVORA has not seen charged, and a refund CIVORA sent and has not seen confirmed. They are applied as the
--     provider's answer (source `reconciliation`), with their receipts and notifications, and still listed (`applied`).
--     Every other difference is for a person (`open`), who settles it with the provider; the next batch shows it gone.
--   - Listed by intent and refund reference and by the provider's reference, never by card (no card data: P8-SEC1).
--   - Written only by payments.reconcile, for the system. Read by the institution's finance staff once the API has
--     authorised them (Cedar reconciliation:view): row-level security on the institution and on that authorisation.
-- Locks: the institution's reconciliation with the provider (an advisory lock), then, for what is applied, the order of
-- migration 1766707200000 (the case's fee, then the intent's row, then the refund's).

-- P8-DB4. One settlement file of one institution and one day, and what matching it found.
CREATE TABLE payments.reconciliation_batch (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                 uuid NOT NULL,
  provider                  text NOT NULL CHECK (provider ~ '^[a-z][a-z0-9-]{1,31}$'),
  mode                      text NOT NULL CHECK (mode IN ('simulated', 'sandbox', 'production')),
  settlement_date           date NOT NULL,
  -- The provider's settlement time zone (IANA): the day runs from midnight to midnight there.
  time_zone                 text NOT NULL CHECK (length(time_zone) BETWEEN 1 AND 64),
  -- The institution's currency: the totals count the lines in it.
  currency                  text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  -- SHA-256 of the file as the adapter gave it (its lines in canonical form).
  file_digest               text NOT NULL CHECK (file_digest ~ '^[0-9a-f]{64}$'),
  line_count                integer NOT NULL CHECK (line_count >= 0),
  payments_expected         integer NOT NULL CHECK (payments_expected >= 0),
  payments_expected_amount  bigint NOT NULL CHECK (payments_expected_amount >= 0),
  payments_found            integer NOT NULL CHECK (payments_found >= 0),
  payments_found_amount     bigint NOT NULL CHECK (payments_found_amount >= 0),
  refunds_expected          integer NOT NULL CHECK (refunds_expected >= 0),
  refunds_expected_amount   bigint NOT NULL CHECK (refunds_expected_amount >= 0),
  refunds_found             integer NOT NULL CHECK (refunds_found >= 0),
  refunds_found_amount      bigint NOT NULL CHECK (refunds_found_amount >= 0),
  difference_count          integer NOT NULL CHECK (difference_count >= 0),
  open_count                integer NOT NULL CHECK (open_count BETWEEN 0 AND difference_count),
  state                     text NOT NULL CHECK (state IN ('matched', 'differences')),
  source                    text NOT NULL CHECK (source IN ('schedule', 'staff')),
  requested_by              uuid,
  created_at                timestamptz NOT NULL,
  CHECK ((source = 'staff') = (requested_by IS NOT NULL)),
  CHECK ((state = 'matched') = (difference_count = 0)),
  CHECK (payments_found + refunds_found = line_count)
);
COMMENT ON TABLE payments.reconciliation_batch IS 'P8-DB4. One settlement file of one institution (merchant) and one day, reconciled with CIVORA''s record (P8-D4). Append-only; the latest batch of a day is the current one. Simulated provider only (P8-DEC1 (a)).';
CREATE UNIQUE INDEX reconciliation_batch_scheduled_once ON payments.reconciliation_batch (tenant_id, provider, settlement_date) WHERE source = 'schedule';
CREATE INDEX ON payments.reconciliation_batch (tenant_id, provider, settlement_date, created_at DESC);

-- Each line of the file, and what it was matched to.
CREATE TABLE payments.reconciliation_line (
  batch_id      uuid NOT NULL REFERENCES payments.reconciliation_batch (id) DEFERRABLE INITIALLY DEFERRED,
  seq           integer NOT NULL CHECK (seq >= 1),
  kind          text NOT NULL CHECK (kind IN ('payment', 'refund')),
  provider_ref  text NOT NULL CHECK (provider_ref ~ '^[A-Za-z0-9_-]{1,128}$' AND provider_ref !~ '^[0-9]{13,19}$'),
  -- What the provider says: CIVORA's intent id (its order reference) and, for a refund, CIVORA's refund id.
  order_ref     uuid NOT NULL,
  refund_ref    uuid,
  amount        bigint NOT NULL CHECK (amount BETWEEN 1 AND 10000000),
  currency      text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  -- What CIVORA matched it to (null: nothing).
  intent_id     uuid REFERENCES payments.payment_intent (id),
  refund_id     uuid REFERENCES payments.refund (id),
  PRIMARY KEY (batch_id, seq),
  CHECK ((kind = 'refund') = (refund_ref IS NOT NULL)),
  CHECK (refund_id IS NULL OR (kind = 'refund' AND intent_id IS NOT NULL))
);
COMMENT ON TABLE payments.reconciliation_line IS 'The lines of a settlement file, as the provider gave them, and the intent or refund each was matched to. Append-only. No card data, no personal data.';
CREATE INDEX ON payments.reconciliation_line (intent_id) WHERE kind = 'payment' AND intent_id IS NOT NULL;
CREATE INDEX ON payments.reconciliation_line (refund_id) WHERE refund_id IS NOT NULL;

-- What did not match, and whether reconciliation settled it.
CREATE TABLE payments.reconciliation_difference (
  batch_id           uuid NOT NULL REFERENCES payments.reconciliation_batch (id) DEFERRABLE INITIALLY DEFERRED,
  seq                integer NOT NULL CHECK (seq >= 1),
  --   charge-without-intent  the provider charged; CIVORA has no intent with its reference
  --   charge-not-recorded    the provider charged an attempt CIVORA had not seen charged (applied when the amount agrees)
  --   charge-amount-differs  the provider charged another amount or currency than the intent's
  --   charge-without-line    CIVORA recorded a charge on this day; the file does not list it
  --   refund-without-record  the provider refunded; CIVORA has no such refund of that payment
  --   refund-not-recorded    the provider refunded what CIVORA has not seen refunded (applied when CIVORA sent it and the
  --                          amount agrees; otherwise for a person: CIVORA holds it failed, rejected or not yet approved)
  --   refund-amount-differs  the provider refunded another amount or currency than the refund's
  --   refund-without-line    CIVORA recorded a refund on this day; the file does not list it
  --   line-repeated          the file lists the same charge or refund twice
  kind               text NOT NULL CHECK (kind IN ('charge-without-intent', 'charge-not-recorded', 'charge-amount-differs', 'charge-without-line',
                                                   'refund-without-record', 'refund-not-recorded', 'refund-amount-differs', 'refund-without-line',
                                                   'line-repeated')),
  resolution         text NOT NULL CHECK (resolution IN ('open', 'applied')),
  line_seq           integer,
  intent_id          uuid REFERENCES payments.payment_intent (id),
  intent_reference   text CHECK (intent_reference ~ '^PAY-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$'),
  refund_id          uuid REFERENCES payments.refund (id),
  refund_reference   text CHECK (refund_reference ~ '^RFD-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$'),
  provider_ref       text CHECK (provider_ref ~ '^[A-Za-z0-9_-]{1,128}$' AND provider_ref !~ '^[0-9]{13,19}$'),
  expected_amount    bigint CHECK (expected_amount BETWEEN 1 AND 10000000),
  expected_currency  text CHECK (expected_currency ~ '^[A-Z]{3}$'),
  found_amount       bigint CHECK (found_amount BETWEEN 1 AND 10000000),
  found_currency     text CHECK (found_currency ~ '^[A-Z]{3}$'),
  -- For `applied`: what applying the provider's word did (applied, duplicate-payment).
  outcome            text CHECK (outcome IN ('applied', 'duplicate-payment')),
  PRIMARY KEY (batch_id, seq),
  FOREIGN KEY (batch_id, line_seq) REFERENCES payments.reconciliation_line (batch_id, seq) DEFERRABLE INITIALLY DEFERRED,
  CHECK ((resolution = 'applied') = (outcome IS NOT NULL)),
  CHECK (resolution = 'open' OR kind IN ('charge-not-recorded', 'refund-not-recorded')),
  CHECK ((kind IN ('charge-without-line', 'refund-without-line')) = (line_seq IS NULL)),
  CHECK ((intent_id IS NULL) = (intent_reference IS NULL)),
  CHECK ((refund_id IS NULL) = (refund_reference IS NULL)),
  CHECK (kind = 'charge-without-intent' OR intent_id IS NOT NULL OR kind = 'refund-without-record')
);
COMMENT ON TABLE payments.reconciliation_difference IS 'P8-D4. What a settlement file and CIVORA''s record did not agree on, by intent, refund and provider reference (never by card). `applied`: settled by reconciliation (the provider''s word was missing and agrees); `open`: for a person. Append-only.';

CREATE TRIGGER reconciliation_batch_append_only BEFORE UPDATE OR DELETE ON payments.reconciliation_batch FOR EACH ROW EXECUTE FUNCTION payments.refuse_change();
CREATE TRIGGER reconciliation_batch_no_truncate BEFORE TRUNCATE ON payments.reconciliation_batch FOR EACH STATEMENT EXECUTE FUNCTION payments.refuse_change();
CREATE TRIGGER reconciliation_line_append_only BEFORE UPDATE OR DELETE ON payments.reconciliation_line FOR EACH ROW EXECUTE FUNCTION payments.refuse_change();
CREATE TRIGGER reconciliation_line_no_truncate BEFORE TRUNCATE ON payments.reconciliation_line FOR EACH STATEMENT EXECUTE FUNCTION payments.refuse_change();
CREATE TRIGGER reconciliation_difference_append_only BEFORE UPDATE OR DELETE ON payments.reconciliation_difference FOR EACH ROW EXECUTE FUNCTION payments.refuse_change();
CREATE TRIGGER reconciliation_difference_no_truncate BEFORE TRUNCATE ON payments.reconciliation_difference FOR EACH STATEMENT EXECUTE FUNCTION payments.refuse_change();

-- The schedule looks for institutions with payments at the provider by the time they started.
CREATE INDEX ON payments.payment_intent (provider, created_at);

CREATE FUNCTION payments.authorised_ledger() RETURNS uuid LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT nullif(current_setting('app.payments_ledger', true), '')::uuid $$;
COMMENT ON FUNCTION payments.authorised_ledger() IS
  'The institution whose reconciliation the API authorised a member of its finance staff to read in this transaction (Cedar reconciliation:view), or null.';

ALTER TABLE payments.reconciliation_batch      ENABLE ROW LEVEL SECURITY;
ALTER TABLE payments.reconciliation_line       ENABLE ROW LEVEL SECURITY;
ALTER TABLE payments.reconciliation_difference ENABLE ROW LEVEL SECURITY;
CREATE POLICY batch_visible_to_finance ON payments.reconciliation_batch FOR SELECT USING (
  payments.current_person() IS NOT NULL AND payments.current_tenant() IS NOT NULL
  AND tenant_id = payments.current_tenant() AND tenant_id = payments.authorised_ledger());
CREATE POLICY line_visible ON payments.reconciliation_line FOR SELECT
  USING (EXISTS (SELECT 1 FROM payments.reconciliation_batch b WHERE b.id = batch_id));
CREATE POLICY difference_visible ON payments.reconciliation_difference FOR SELECT
  USING (EXISTS (SELECT 1 FROM payments.reconciliation_batch b WHERE b.id = batch_id));

-- When the provider charged an intent, as CIVORA knows it: the time its webhook gave, else when CIVORA recorded it.
CREATE FUNCTION payments.charged_at(p_intent uuid, p_paid_at timestamptz) RETURNS timestamptz
  LANGUAGE sql STABLE SET search_path = pg_catalog, payments AS $$
  SELECT coalesce((SELECT e.provider_at FROM payment_event e WHERE e.intent_id = p_intent AND e.source = 'provider'
                     AND e.kind IN ('succeeded', 'duplicate') ORDER BY e.seq LIMIT 1), p_paid_at)
$$;

-- When the provider refunded, as CIVORA knows it: the time its webhook gave, else when CIVORA recorded it.
CREATE FUNCTION payments.refunded_at(p_intent uuid, p_refund uuid, p_settled_at timestamptz) RETURNS timestamptz
  LANGUAGE sql STABLE SET search_path = pg_catalog, payments AS $$
  SELECT coalesce((SELECT e.provider_at FROM payment_event e WHERE e.intent_id = p_intent AND e.refund_id = p_refund AND e.source = 'provider'
                     AND e.kind = 'refund-succeeded' ORDER BY e.seq LIMIT 1), p_settled_at)
$$;

-- Does the current file of another day list this charge (p_refund null) or refund? Then it is matched there.
CREATE FUNCTION payments.listed_on_another_day(p_tenant uuid, p_provider text, p_day date, p_intent uuid, p_refund uuid) RETURNS boolean
  LANGUAGE sql STABLE SET search_path = pg_catalog, payments AS $$
  SELECT EXISTS (
    SELECT 1 FROM reconciliation_line l JOIN reconciliation_batch b ON b.id = l.batch_id
     WHERE b.tenant_id = p_tenant AND b.provider = p_provider AND b.settlement_date <> p_day
       AND CASE WHEN p_refund IS NULL THEN l.kind = 'payment' AND l.intent_id = p_intent ELSE l.refund_id = p_refund END
       AND b.id = (SELECT c.id FROM reconciliation_batch c WHERE c.tenant_id = b.tenant_id AND c.provider = b.provider
                    AND c.settlement_date = b.settlement_date ORDER BY c.created_at DESC, c.id DESC LIMIT 1))
$$;

CREATE FUNCTION payments.add_difference(p_batch uuid, p_seq integer, p_kind text, p_resolution text, p_line integer, p_intent uuid, p_refund uuid,
    p_provider_ref text, p_expected bigint, p_expected_currency text, p_found bigint, p_found_currency text, p_outcome text) RETURNS void
  LANGUAGE sql SET search_path = pg_catalog, payments AS $$
  INSERT INTO reconciliation_difference (batch_id, seq, kind, resolution, line_seq, intent_id, intent_reference, refund_id, refund_reference,
                                         provider_ref, expected_amount, expected_currency, found_amount, found_currency, outcome)
  VALUES (p_batch, p_seq, p_kind, p_resolution, p_line, p_intent, (SELECT i.reference FROM payment_intent i WHERE i.id = p_intent),
          p_refund, (SELECT r.reference FROM refund r WHERE r.id = p_refund), p_provider_ref, p_expected, p_expected_currency, p_found,
          p_found_currency, p_outcome)
$$;

-- P8-D4. Reconciles one settlement file (p_lines: the adapter's lines, as JSON) of one institution and one day with
-- CIVORA's record. For the system (42501 for a person). 22023: not a settlement of that day. A scheduled run of a day
-- already reconciled by the schedule returns that batch (`already-done`). Returns the batch, what was found, the count
-- of each kind of difference by resolution, and the attempts an applied charge closed (the API closes their pages at the
-- provider, as after a webhook).
CREATE FUNCTION payments.reconcile(p_tenant uuid, p_provider text, p_mode text, p_day date, p_time_zone text, p_currency text,
    p_lines jsonb, p_digest text, p_source text, p_requested_by uuid)
  RETURNS TABLE (batch uuid, outcome text, state text, differences integer, open_differences integer, kinds jsonb, cancelled uuid[])
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, payments AS $$
DECLARE
  c_uuid   CONSTANT text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  v_batch  uuid := gen_random_uuid();
  v_done   reconciliation_batch;
  v_at     timestamptz;
  v_from   timestamptz;
  v_to     timestamptz;
  v_line   record;
  v_kind   text;
  v_pref   text;
  v_oref   uuid;
  v_rref   uuid;
  v_amount bigint;
  v_cur    text;
  v_i      payment_intent;
  v_r      refund;
  v_found  boolean;
  v_out    text;
  v_more   uuid[];
  v_gone   uuid[] := '{}';
  v_seen_i uuid[] := '{}';
  v_seen_r uuid[] := '{}';
  v_seq    integer := 0;
  v_dseq   integer := 0;
  v_open   integer := 0;
  v_pf     integer := 0;
  v_pfa    bigint := 0;
  v_rf     integer := 0;
  v_rfa    bigint := 0;
  v_pe     integer;
  v_pea    bigint;
  v_re     integer;
  v_rea    bigint;
  v_kinds  jsonb;
BEGIN
  IF current_person() IS NOT NULL OR current_tenant() IS NOT NULL THEN
    RAISE EXCEPTION 'reconciliation runs for the system, not for a person' USING ERRCODE = '42501';
  END IF;
  IF p_tenant IS NULL OR p_provider IS NULL OR p_provider !~ '^[a-z][a-z0-9-]{1,31}$' OR p_mode IS NULL OR p_mode NOT IN ('simulated', 'sandbox', 'production')
     OR p_day IS NULL OR p_currency IS NULL OR p_currency !~ '^[A-Z]{3}$' OR p_digest IS NULL OR p_digest !~ '^[0-9a-f]{64}$'
     OR p_source IS NULL OR p_source NOT IN ('schedule', 'staff') OR ((p_source = 'staff') <> (p_requested_by IS NOT NULL))
     OR p_lines IS NULL OR jsonb_typeof(p_lines) <> 'array' OR jsonb_array_length(p_lines) > 50000
     OR p_time_zone IS NULL OR length(p_time_zone) > 64 OR NOT EXISTS (SELECT 1 FROM pg_timezone_names z WHERE z.name = p_time_zone) THEN
    RAISE EXCEPTION 'not a settlement to reconcile' USING ERRCODE = '22023';
  END IF;
  v_from := p_day::timestamp AT TIME ZONE p_time_zone;
  v_to := (p_day + 1)::timestamp AT TIME ZONE p_time_zone;
  IF v_from > clock_timestamp() THEN
    RAISE EXCEPTION 'that day has not started at the provider' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('payments:reconcile:' || p_tenant::text || ':' || p_provider, 0));
  IF p_source = 'schedule' THEN
    SELECT * INTO v_done FROM reconciliation_batch b
     WHERE b.tenant_id = p_tenant AND b.provider = p_provider AND b.settlement_date = p_day AND b.source = 'schedule';
    IF FOUND THEN
      RETURN QUERY SELECT v_done.id, 'already-done'::text, v_done.state, v_done.difference_count, v_done.open_count, '{}'::jsonb, '{}'::uuid[];
      RETURN;
    END IF;
  END IF;
  v_at := clock_timestamp();

  FOR v_line IN SELECT x.e, x.ord FROM jsonb_array_elements(p_lines) WITH ORDINALITY AS x(e, ord) ORDER BY x.ord LOOP
    v_seq := v_seq + 1;
    IF jsonb_typeof(v_line.e) <> 'object' THEN
      RAISE EXCEPTION 'line % is not a settlement line', v_seq USING ERRCODE = '22023';
    END IF;
    v_kind := v_line.e->>'kind';
    v_pref := v_line.e->>'providerRef';
    v_cur := v_line.e->>'currency';
    IF v_kind IS NULL OR v_kind NOT IN ('payment', 'refund')
       OR v_pref IS NULL OR v_pref !~ '^[A-Za-z0-9_-]{1,128}$' OR v_pref ~ '^[0-9]{13,19}$'
       OR lower(v_line.e->>'intentId') IS NULL OR lower(v_line.e->>'intentId') !~ c_uuid
       OR (v_kind = 'refund') <> (v_line.e ? 'refundId')
       OR (v_kind = 'refund' AND (lower(v_line.e->>'refundId') IS NULL OR lower(v_line.e->>'refundId') !~ c_uuid))
       OR jsonb_typeof(v_line.e->'amount') IS DISTINCT FROM 'number' OR (v_line.e->'amount')::text !~ '^[0-9]{1,8}$'
       OR v_cur IS NULL OR v_cur !~ '^[A-Z]{3}$'
       OR (v_line.e->>'settledOn') IS DISTINCT FROM to_char(p_day, 'YYYY-MM-DD') THEN
      RAISE EXCEPTION 'line % is not a settlement line of this day', v_seq USING ERRCODE = '22023';
    END IF;
    v_oref := lower(v_line.e->>'intentId')::uuid;
    v_rref := CASE WHEN v_kind = 'refund' THEN lower(v_line.e->>'refundId')::uuid END;
    v_amount := (v_line.e->'amount')::text::bigint;
    IF v_amount NOT BETWEEN 1 AND 10000000 THEN
      RAISE EXCEPTION 'line % is not a settlement line of this day', v_seq USING ERRCODE = '22023';
    END IF;

    IF v_kind = 'payment' THEN
      v_pf := v_pf + 1;
      IF v_cur = p_currency THEN v_pfa := v_pfa + v_amount; END IF;
      SELECT * INTO v_i FROM payment_intent i WHERE i.tenant_id = p_tenant AND i.provider = p_provider AND i.provider_ref = v_pref;
      v_found := FOUND;
      IF NOT v_found THEN
        -- CIVORA never learnt the provider's reference (the answer to its creation was lost): its own intent id.
        SELECT * INTO v_i FROM payment_intent i WHERE i.id = v_oref AND i.tenant_id = p_tenant AND i.provider = p_provider AND i.provider_ref IS NULL;
        v_found := FOUND;
      END IF;
      IF NOT v_found THEN
        v_dseq := v_dseq + 1; v_open := v_open + 1;
        PERFORM add_difference(v_batch, v_dseq, 'charge-without-intent', 'open', v_seq, NULL, NULL, v_pref, NULL, NULL, v_amount, v_cur, NULL);
        INSERT INTO reconciliation_line (batch_id, seq, kind, provider_ref, order_ref, refund_ref, amount, currency, intent_id, refund_id)
        VALUES (v_batch, v_seq, v_kind, v_pref, v_oref, NULL, v_amount, v_cur, NULL, NULL);
        CONTINUE;
      END IF;
      INSERT INTO reconciliation_line (batch_id, seq, kind, provider_ref, order_ref, refund_ref, amount, currency, intent_id, refund_id)
      VALUES (v_batch, v_seq, v_kind, v_pref, v_oref, NULL, v_amount, v_cur, v_i.id, NULL);
      IF v_i.id = ANY (v_seen_i) THEN
        v_dseq := v_dseq + 1; v_open := v_open + 1;
        PERFORM add_difference(v_batch, v_dseq, 'line-repeated', 'open', v_seq, v_i.id, NULL, v_pref, v_i.amount, v_i.currency, v_amount, v_cur, NULL);
        CONTINUE;
      END IF;
      v_seen_i := v_seen_i || v_i.id;
      IF v_amount <> v_i.amount OR v_cur <> v_i.currency THEN
        v_dseq := v_dseq + 1; v_open := v_open + 1;
        PERFORM add_difference(v_batch, v_dseq, 'charge-amount-differs', 'open', v_seq, v_i.id, NULL, v_pref, v_i.amount, v_i.currency, v_amount, v_cur, NULL);
        CONTINUE;
      END IF;
      IF v_i.state IN ('succeeded', 'duplicate', 'refund-pending', 'refunded', 'partially-refunded') THEN
        CONTINUE;  -- matched
      END IF;
      -- created, pending, failed, expired or cancelled: the provider charged an attempt CIVORA had not seen charged.
      PERFORM pg_advisory_xact_lock(hashtextextended('payments:fee:' || v_i.case_id::text || ':' || v_i.fee_code, 0));
      SELECT * INTO v_i FROM payment_intent i WHERE i.id = v_i.id FOR UPDATE;
      IF v_i.state IN ('succeeded', 'duplicate', 'refund-pending', 'refunded', 'partially-refunded') THEN
        CONTINUE;  -- a webhook settled it meanwhile: matched
      END IF;
      SELECT s.outcome, s.cancelled INTO v_out, v_more
        FROM settle_success(v_i, v_pref, v_at, 'reconciliation', p_provider, NULL, v_amount, v_cur, NULL) s;
      v_gone := v_gone || coalesce(v_more, '{}');
      v_dseq := v_dseq + 1;
      PERFORM add_difference(v_batch, v_dseq, 'charge-not-recorded', 'applied', v_seq, v_i.id, NULL, v_pref, v_i.amount, v_i.currency, v_amount, v_cur,
                             CASE WHEN v_out = 'duplicate-payment' THEN 'duplicate-payment' ELSE 'applied' END);
      CONTINUE;
    END IF;

    -- A refund line.
    v_rf := v_rf + 1;
    IF v_cur = p_currency THEN v_rfa := v_rfa + v_amount; END IF;
    SELECT r.* INTO v_r FROM refund r JOIN payment_intent i ON i.id = r.intent_id
     WHERE r.id = v_rref AND r.tenant_id = p_tenant AND i.provider = p_provider AND i.provider_ref = v_pref;
    IF NOT FOUND THEN
      -- The payment it names, when CIVORA knows it: to help the person who looks into it.
      SELECT * INTO v_i FROM payment_intent i WHERE i.tenant_id = p_tenant AND i.provider = p_provider AND i.provider_ref = v_pref;
      v_found := FOUND;
      v_dseq := v_dseq + 1; v_open := v_open + 1;
      PERFORM add_difference(v_batch, v_dseq, 'refund-without-record', 'open', v_seq, CASE WHEN v_found THEN v_i.id END, NULL, v_pref, NULL, NULL,
                             v_amount, v_cur, NULL);
      INSERT INTO reconciliation_line (batch_id, seq, kind, provider_ref, order_ref, refund_ref, amount, currency, intent_id, refund_id)
      VALUES (v_batch, v_seq, v_kind, v_pref, v_oref, v_rref, v_amount, v_cur, CASE WHEN v_found THEN v_i.id END, NULL);
      CONTINUE;
    END IF;
    INSERT INTO reconciliation_line (batch_id, seq, kind, provider_ref, order_ref, refund_ref, amount, currency, intent_id, refund_id)
    VALUES (v_batch, v_seq, v_kind, v_pref, v_oref, v_rref, v_amount, v_cur, v_r.intent_id, v_r.id);
    IF v_r.id = ANY (v_seen_r) THEN
      v_dseq := v_dseq + 1; v_open := v_open + 1;
      PERFORM add_difference(v_batch, v_dseq, 'line-repeated', 'open', v_seq, v_r.intent_id, v_r.id, v_pref, v_r.amount, v_r.currency, v_amount, v_cur, NULL);
      CONTINUE;
    END IF;
    v_seen_r := v_seen_r || v_r.id;
    IF v_amount <> v_r.amount OR v_cur <> v_r.currency THEN
      v_dseq := v_dseq + 1; v_open := v_open + 1;
      PERFORM add_difference(v_batch, v_dseq, 'refund-amount-differs', 'open', v_seq, v_r.intent_id, v_r.id, v_pref, v_r.amount, v_r.currency, v_amount, v_cur, NULL);
      CONTINUE;
    END IF;
    IF v_r.state = 'succeeded' THEN
      CONTINUE;  -- matched
    END IF;
    IF v_r.state IN ('approved', 'pending') THEN
      -- CIVORA sent it and has not seen it confirmed: the provider's word, as its webhook would have given it.
      SELECT * INTO v_i FROM payment_intent i WHERE i.id = v_r.intent_id;
      PERFORM pg_advisory_xact_lock(hashtextextended('payments:fee:' || v_i.case_id::text || ':' || v_i.fee_code, 0));
      SELECT * INTO v_i FROM payment_intent i WHERE i.id = v_r.intent_id FOR UPDATE;
      SELECT * INTO v_r FROM refund r WHERE r.id = v_r.id FOR UPDATE;
      IF v_r.state = 'succeeded' THEN
        CONTINUE;  -- its webhook came meanwhile: matched
      END IF;
      IF v_r.state IN ('approved', 'pending') THEN
        UPDATE refund r SET state = 'succeeded', settled_at = v_at, version = r.version + 1, updated_at = v_at WHERE r.id = v_r.id RETURNING * INTO v_r;
        UPDATE payment_intent i SET refunded_amount = i.refunded_amount + v_r.amount,
               state = CASE WHEN i.refunded_amount + v_r.amount = i.amount THEN 'refunded' ELSE 'partially-refunded' END,
               version = i.version + 1, updated_at = v_at
         WHERE i.id = v_i.id RETURNING * INTO v_i;
        PERFORM issue_receipt(v_i, v_r, v_at);
        PERFORM log_refund(v_i, v_r, v_at, 'refund-succeeded', 'reconciliation', NULL, p_provider, NULL, v_amount, v_cur, NULL);
        v_dseq := v_dseq + 1;
        PERFORM add_difference(v_batch, v_dseq, 'refund-not-recorded', 'applied', v_seq, v_r.intent_id, v_r.id, v_pref, v_r.amount, v_r.currency,
                               v_amount, v_cur, 'applied');
        CONTINUE;
      END IF;
    END IF;
    -- failed, rejected or awaiting approval at CIVORA, refunded at the provider: for a person.
    v_dseq := v_dseq + 1; v_open := v_open + 1;
    PERFORM add_difference(v_batch, v_dseq, 'refund-not-recorded', 'open', v_seq, v_r.intent_id, v_r.id, v_pref, v_r.amount, v_r.currency, v_amount, v_cur, NULL);
  END LOOP;

  -- What CIVORA recorded on this day and the file does not list.
  FOR v_i IN SELECT i.* FROM payment_intent i
     WHERE i.tenant_id = p_tenant AND i.provider = p_provider
       AND i.state IN ('succeeded', 'duplicate', 'refund-pending', 'refunded', 'partially-refunded')
       AND i.paid_at >= v_from - interval '1 day' AND i.paid_at < v_to + interval '7 days'
       AND charged_at(i.id, i.paid_at) >= v_from AND charged_at(i.id, i.paid_at) < v_to
       AND NOT (i.id = ANY (v_seen_i))
       AND NOT listed_on_another_day(p_tenant, p_provider, p_day, i.id, NULL)
     ORDER BY i.paid_at, i.id LOOP
    v_dseq := v_dseq + 1; v_open := v_open + 1;
    PERFORM add_difference(v_batch, v_dseq, 'charge-without-line', 'open', NULL, v_i.id, NULL, v_i.provider_ref, v_i.amount, v_i.currency, NULL, NULL, NULL);
  END LOOP;
  FOR v_r IN SELECT r.* FROM refund r JOIN payment_intent i ON i.id = r.intent_id
     WHERE r.tenant_id = p_tenant AND i.provider = p_provider AND r.state = 'succeeded'
       AND r.settled_at >= v_from - interval '1 day' AND r.settled_at < v_to + interval '7 days'
       AND refunded_at(r.intent_id, r.id, r.settled_at) >= v_from AND refunded_at(r.intent_id, r.id, r.settled_at) < v_to
       AND NOT (r.id = ANY (v_seen_r))
       AND NOT listed_on_another_day(p_tenant, p_provider, p_day, r.intent_id, r.id)
     ORDER BY r.settled_at, r.id LOOP
    v_dseq := v_dseq + 1; v_open := v_open + 1;
    PERFORM add_difference(v_batch, v_dseq, 'refund-without-line', 'open', NULL, v_r.intent_id, v_r.id, NULL, v_r.amount, v_r.currency, NULL, NULL, NULL);
  END LOOP;

  -- What CIVORA's record says the day holds, now that what reconciliation settled is applied.
  SELECT count(*), coalesce(sum(i.amount) FILTER (WHERE i.currency = p_currency), 0) INTO v_pe, v_pea FROM payment_intent i
   WHERE i.tenant_id = p_tenant AND i.provider = p_provider
     AND i.state IN ('succeeded', 'duplicate', 'refund-pending', 'refunded', 'partially-refunded')
     AND (i.id = ANY (v_seen_i)
          OR (i.paid_at >= v_from - interval '1 day' AND i.paid_at < v_to + interval '7 days'
              AND charged_at(i.id, i.paid_at) >= v_from AND charged_at(i.id, i.paid_at) < v_to
              AND NOT listed_on_another_day(p_tenant, p_provider, p_day, i.id, NULL)));
  SELECT count(*), coalesce(sum(r.amount) FILTER (WHERE r.currency = p_currency), 0) INTO v_re, v_rea FROM refund r JOIN payment_intent i ON i.id = r.intent_id
   WHERE r.tenant_id = p_tenant AND i.provider = p_provider AND r.state = 'succeeded'
     AND (r.id = ANY (v_seen_r)
          OR (r.settled_at >= v_from - interval '1 day' AND r.settled_at < v_to + interval '7 days'
              AND refunded_at(r.intent_id, r.id, r.settled_at) >= v_from AND refunded_at(r.intent_id, r.id, r.settled_at) < v_to
              AND NOT listed_on_another_day(p_tenant, p_provider, p_day, r.intent_id, r.id)));

  INSERT INTO reconciliation_batch (id, tenant_id, provider, mode, settlement_date, time_zone, currency, file_digest, line_count,
                                    payments_expected, payments_expected_amount, payments_found, payments_found_amount,
                                    refunds_expected, refunds_expected_amount, refunds_found, refunds_found_amount,
                                    difference_count, open_count, state, source, requested_by, created_at)
  VALUES (v_batch, p_tenant, p_provider, p_mode, p_day, p_time_zone, p_currency, p_digest, v_seq,
          v_pe, v_pea, v_pf, v_pfa, v_re, v_rea, v_rf, v_rfa,
          v_dseq, v_open, CASE WHEN v_dseq = 0 THEN 'matched' ELSE 'differences' END, p_source, p_requested_by, v_at);
  SELECT coalesce(jsonb_object_agg(k, n), '{}'::jsonb) INTO v_kinds
    FROM (SELECT d.kind || ':' || d.resolution AS k, count(*) AS n FROM reconciliation_difference d WHERE d.batch_id = v_batch GROUP BY 1) x;
  RETURN QUERY SELECT v_batch, 'reconciled'::text, CASE WHEN v_dseq = 0 THEN 'matched' ELSE 'differences' END, v_dseq, v_open, v_kinds, v_gone;
END $$;

-- The institutions whose day the schedule has not reconciled yet: those with a payment started at the provider in the
-- 31 days up to the end of that day. For the system.
CREATE FUNCTION payments.reconciliation_due(p_provider text, p_day date, p_time_zone text) RETURNS TABLE (tenant_id uuid)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, payments AS $$
DECLARE
  v_to timestamptz;
BEGIN
  IF current_person() IS NOT NULL OR current_tenant() IS NOT NULL THEN
    RAISE EXCEPTION 'for the system' USING ERRCODE = '42501';
  END IF;
  IF p_provider IS NULL OR p_day IS NULL OR p_time_zone IS NULL OR NOT EXISTS (SELECT 1 FROM pg_timezone_names z WHERE z.name = p_time_zone) THEN
    RAISE EXCEPTION 'a provider, a day and a time zone' USING ERRCODE = '22023';
  END IF;
  v_to := (p_day + 1)::timestamp AT TIME ZONE p_time_zone;
  RETURN QUERY SELECT DISTINCT i.tenant_id FROM payment_intent i
   WHERE i.provider = p_provider AND i.created_at >= v_to - interval '32 days' AND i.created_at < v_to
     AND NOT EXISTS (SELECT 1 FROM reconciliation_batch b WHERE b.tenant_id = i.tenant_id AND b.provider = p_provider
                       AND b.settlement_date = p_day AND b.source = 'schedule')
   ORDER BY 1;
END $$;

REVOKE ALL ON FUNCTION payments.charged_at(uuid, timestamptz), payments.refunded_at(uuid, uuid, timestamptz),
  payments.listed_on_another_day(uuid, text, date, uuid, uuid),
  payments.add_difference(uuid, integer, text, text, integer, uuid, uuid, text, bigint, text, bigint, text, text),
  payments.reconcile(uuid, text, text, date, text, text, jsonb, text, text, uuid), payments.reconciliation_due(text, date, text) FROM PUBLIC;
GRANT SELECT ON payments.reconciliation_batch, payments.reconciliation_line, payments.reconciliation_difference TO civora_core_app;
GRANT EXECUTE ON FUNCTION payments.authorised_ledger(), payments.reconcile(uuid, text, text, date, text, text, jsonb, text, text, uuid),
  payments.reconciliation_due(text, date, text) TO civora_core_app;

-- Down Migration
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM payments.reconciliation_batch) THEN
    RAISE EXCEPTION 'reconciliation batches exist; going below Phase 8 week 5 would lose them' USING ERRCODE = '55000';
  END IF;
END $$;
DROP FUNCTION payments.reconciliation_due(text, date, text);
DROP FUNCTION payments.reconcile(uuid, text, text, date, text, text, jsonb, text, text, uuid);
DROP FUNCTION payments.add_difference(uuid, integer, text, text, integer, uuid, uuid, text, bigint, text, bigint, text, text);
DROP FUNCTION payments.listed_on_another_day(uuid, text, date, uuid, uuid);
DROP FUNCTION payments.refunded_at(uuid, uuid, timestamptz);
DROP FUNCTION payments.charged_at(uuid, timestamptz);
DROP TABLE payments.reconciliation_difference;
DROP TABLE payments.reconciliation_line;
DROP TABLE payments.reconciliation_batch;
DROP FUNCTION payments.authorised_ledger();
DROP INDEX payments.payment_intent_provider_created_at_idx;
