-- Up Migration
-- Phase 8, week 1 (P8-DB1, P8-DB2, P8-API1, P8-API2; docs/phase-8/01 §2, §3): payment intents, in their own schema (ADR-001).
-- Built against a SIMULATED provider only (founder decision P8-DEC1 (a)): no agreement, no sandbox, no merchant account,
-- no real money. CIVORA never holds funds and never sees card data (P8-SEC1): no column can hold a card number, an
-- expiry date or a security code.
--   - An intent is one attempt to pay one fee of one case. The amount and currency come from the case type's fee in the
--     country pack, read by the API (P8-SEC3); the client sends only the case and the fee's code.
--   - The client's Idempotency-Key is unique per payer: the same key with the same request finds the same intent; the
--     same key with another request is refused (P8001).
--   - At most one successful intent per case and fee (P8-AC1): a unique partial index. At most one open intent (created
--     or pending) per case and fee: a second attempt while one is open is refused (P8003) with the open one's id, so the
--     client resumes it instead of starting a second charge. An open intent past its expiry is marked expired first.
--   - Every change is in an append-only history and writes an outbox entry (ADR-008), in the same transaction.
-- Locks are always taken in the same order: the payer's key (an advisory lock), the case's fee (an advisory lock), then
-- the intent's row.
-- Writes go only through the SECURITY DEFINER functions below, with the caller in transaction-local settings.
-- Webhooks and the states after `pending` are week 2; receipts week 4; reconciliation week 5.

CREATE SCHEMA payments;

CREATE FUNCTION payments.current_person() RETURNS uuid LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT nullif(current_setting('app.person_id', true), '')::uuid $$;
CREATE FUNCTION payments.current_tenant() RETURNS uuid LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT nullif(current_setting('app.tenant_id', true), '')::uuid $$;
CREATE FUNCTION payments.utc_text(p timestamptz) RETURNS text LANGUAGE sql IMMUTABLE SET search_path = pg_catalog
  AS $$ SELECT to_char(p AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') $$;

-- P8-DB1. Personal: the payer sees theirs (institution staff: week 3, through Cedar).
CREATE TABLE payments.payment_intent (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reference          text NOT NULL UNIQUE CHECK (reference ~ '^PAY-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$'),
  tenant_id          uuid NOT NULL,
  office_id          uuid,
  case_id            uuid NOT NULL,
  case_type          text NOT NULL CHECK (length(case_type) BETWEEN 1 AND 64),
  case_type_version  text NOT NULL CHECK (length(case_type_version) BETWEEN 1 AND 32),
  fee_code           text NOT NULL CHECK (fee_code ~ '^[A-Z][A-Z0-9-]{1,31}$'),
  amount             bigint NOT NULL CHECK (amount BETWEEN 1 AND 10000000),
  currency           text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  payer_id           uuid NOT NULL,
  provider           text NOT NULL CHECK (provider ~ '^[a-z][a-z0-9-]{1,31}$'),
  mode               text NOT NULL CHECK (mode IN ('simulated', 'sandbox', 'production')),
  -- A provider's reference is never a bare run of 13 to 19 digits (a card number's shape, P8-SEC1).
  provider_ref       text CHECK (provider_ref ~ '^[A-Za-z0-9_-]{1,128}$' AND provider_ref !~ '^[0-9]{13,19}$'),
  redirect_url       text CHECK (length(redirect_url) <= 1000 AND redirect_url ~ '^https://'),
  state              text NOT NULL CHECK (state IN ('created', 'pending', 'succeeded', 'failed', 'cancelled', 'expired',
                                                    'refund-pending', 'refunded', 'partially-refunded')),
  idempotency_key    uuid NOT NULL,
  request_digest     text NOT NULL CHECK (request_digest ~ '^[0-9a-f]{64}$'),
  expires_at         timestamptz NOT NULL,
  version            integer NOT NULL DEFAULT 1,
  created_at         timestamptz NOT NULL,
  updated_at         timestamptz NOT NULL,
  CONSTRAINT payment_intent_key_once UNIQUE (payer_id, idempotency_key),
  CHECK (state <> 'pending' OR (provider_ref IS NOT NULL AND redirect_url IS NOT NULL)),
  CHECK (state IN ('created', 'expired', 'cancelled') OR provider_ref IS NOT NULL),
  CHECK (expires_at > created_at)
);
COMMENT ON TABLE payments.payment_intent IS 'P8-DB1. One attempt to pay one fee of one case, at a provider (simulated only: P8-DEC1 (a)). Amounts are integers in the currency''s smallest unit (millimes for TND). No card data.';
COMMENT ON COLUMN payments.payment_intent.case_id IS 'A case of the cases module, by reference (ADR-001); checked by the API as the payer''s own open case. Never joined.';
COMMENT ON COLUMN payments.payment_intent.request_digest IS 'SHA-256 of the request the Idempotency-Key was first used with (case and fee): the same key with another request is refused.';
-- P8-AC1: exactly one successful payment per fee.
CREATE UNIQUE INDEX payment_intent_paid_once ON payments.payment_intent (case_id, fee_code)
  WHERE state IN ('succeeded', 'refund-pending', 'refunded', 'partially-refunded');
-- One attempt at a time per fee: a second charge cannot be started while one is open.
CREATE UNIQUE INDEX payment_intent_one_open ON payments.payment_intent (case_id, fee_code) WHERE state IN ('created', 'pending');
CREATE INDEX ON payments.payment_intent (payer_id, created_at DESC);
CREATE INDEX ON payments.payment_intent (tenant_id, created_at DESC);
CREATE UNIQUE INDEX payment_intent_provider_ref ON payments.payment_intent (provider, provider_ref) WHERE provider_ref IS NOT NULL;

-- P8-DB2. Append-only.
CREATE TABLE payments.payment_event (
  intent_id          uuid NOT NULL REFERENCES payments.payment_intent (id),
  seq                integer NOT NULL CHECK (seq >= 1),
  at                 timestamptz NOT NULL,
  kind               text NOT NULL CHECK (kind IN ('created', 'sent-to-provider', 'expired')),
  source             text NOT NULL CHECK (source IN ('api', 'provider', 'reconciliation', 'staff', 'system')),
  actor_id           uuid,
  provider           text CHECK (provider ~ '^[a-z][a-z0-9-]{1,31}$'),
  provider_event_id  text CHECK (provider_event_id ~ '^[A-Za-z0-9_-]{1,128}$' AND provider_event_id !~ '^[0-9]{13,19}$'),
  amount             bigint CHECK (amount BETWEEN 0 AND 10000000),
  currency           text CHECK (currency ~ '^[A-Z]{3}$'),
  state              text NOT NULL,
  PRIMARY KEY (intent_id, seq),
  CONSTRAINT payment_event_provider_once UNIQUE (provider, provider_event_id),
  CHECK ((source IN ('api', 'staff')) = (actor_id IS NOT NULL)),
  CHECK ((provider_event_id IS NULL) OR (provider IS NOT NULL AND source = 'provider'))
);
COMMENT ON TABLE payments.payment_event IS 'P8-DB2. Append-only history of each intent. A provider''s event id is recorded once: a webhook delivered twice is kept once (week 2).';
CREATE FUNCTION payments.refuse_change() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  RAISE EXCEPTION 'payments.% is append-only', TG_TABLE_NAME USING ERRCODE = '55000';
END $$;
CREATE TRIGGER payment_event_append_only BEFORE UPDATE OR DELETE ON payments.payment_event FOR EACH ROW EXECUTE FUNCTION payments.refuse_change();
CREATE TRIGGER payment_event_no_truncate BEFORE TRUNCATE ON payments.payment_event FOR EACH STATEMENT EXECUTE FUNCTION payments.refuse_change();

CREATE TABLE payments.outbox (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_type     text NOT NULL CHECK (event_type IN ('payment.created', 'payment.sent-to-provider', 'payment.expired')),
  intent_id      uuid NOT NULL,
  seq            integer NOT NULL,
  payload        jsonb NOT NULL CHECK (length(payload::text) <= 2000),
  created_at     timestamptz NOT NULL DEFAULT now(),
  published_at   timestamptz,
  claimed_until  timestamptz,
  attempts       integer NOT NULL DEFAULT 0,
  UNIQUE (intent_id, seq)
);
COMMENT ON TABLE payments.outbox IS 'Transactional outbox (ADR-008). Payload: references (intent, tenant, office, case, payer), the fee, amount, currency and state. No names, no contact details, no card data.';
CREATE INDEX ON payments.outbox (id) WHERE published_at IS NULL;

ALTER TABLE payments.payment_intent ENABLE ROW LEVEL SECURITY;
ALTER TABLE payments.payment_event  ENABLE ROW LEVEL SECURITY;
ALTER TABLE payments.outbox         ENABLE ROW LEVEL SECURITY;
-- The payer acting as a citizen (no tenant in the request).
CREATE POLICY intent_visible ON payments.payment_intent FOR SELECT USING (
  payments.current_tenant() IS NULL AND payer_id = payments.current_person());
CREATE POLICY event_visible ON payments.payment_event FOR SELECT
  USING (EXISTS (SELECT 1 FROM payments.payment_intent i WHERE i.id = intent_id));
-- No policy on the outbox: the application role reads it only through claim_outbox.

CREATE FUNCTION payments.log_change(p_intent payments.payment_intent, p_seq integer, p_at timestamptz, p_kind text, p_source text,
    p_actor uuid) RETURNS void
  LANGUAGE plpgsql SET search_path = pg_catalog, payments AS $$
BEGIN
  INSERT INTO payment_event (intent_id, seq, at, kind, source, actor_id, amount, currency, state)
  VALUES (p_intent.id, p_seq, p_at, p_kind, p_source, p_actor, p_intent.amount, p_intent.currency, p_intent.state);
  INSERT INTO outbox (event_type, intent_id, seq, payload)
  VALUES ('payment.' || p_kind, p_intent.id, p_seq, jsonb_strip_nulls(jsonb_build_object(
    'intentId', p_intent.id, 'reference', p_intent.reference, 'tenantId', p_intent.tenant_id, 'officeId', p_intent.office_id,
    'caseId', p_intent.case_id, 'payerId', p_intent.payer_id, 'feeCode', p_intent.fee_code, 'amount', p_intent.amount,
    'currency', p_intent.currency, 'state', p_intent.state, 'at', utc_text(p_at), 'seq', p_seq)));
END $$;

CREATE FUNCTION payments.next_seq(p_intent uuid) RETURNS integer LANGUAGE sql STABLE SET search_path = pg_catalog, payments
  AS $$ SELECT coalesce(max(e.seq), 0) + 1 FROM payment_event e WHERE e.intent_id = p_intent $$;

-- A citizen starts paying a fee of their own open case (the API has checked the case and read the fee from the pack).
-- Returns the intent and whether it was made now (false: the same key and request were seen before).
-- SQLSTATEs: P8001 the key was used with another request (422); P8002 the fee is already paid (409); P8003 a payment
-- of this fee is open (409; the HINT holds its id when it is the caller's).
CREATE FUNCTION payments.create_intent(p_case uuid, p_tenant uuid, p_office uuid, p_case_type text, p_case_type_version text,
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

-- The provider has the payment: its reference and page. A retry (the same intent, the same reference) changes nothing.
CREATE FUNCTION payments.set_redirect(p_intent uuid, p_provider_ref text, p_redirect text) RETURNS TABLE (version integer, state text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, payments AS $$
DECLARE
  v_person uuid := current_person();
  v_i      payment_intent;
  v_at     timestamptz;
BEGIN
  IF v_person IS NULL OR current_tenant() IS NOT NULL THEN
    RAISE EXCEPTION 'a fee is paid by a citizen for their own case' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_i FROM payment_intent i WHERE i.id = p_intent AND i.payer_id = v_person FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'payment not found' USING ERRCODE = '42704'; END IF;
  IF v_i.state = 'pending' AND v_i.provider_ref = p_provider_ref THEN
    RETURN QUERY SELECT v_i.version, v_i.state;
    RETURN;
  END IF;
  IF v_i.state <> 'created' THEN
    RAISE EXCEPTION 'the payment is %', v_i.state USING ERRCODE = '55000';
  END IF;
  IF v_i.expires_at <= now() THEN
    RAISE EXCEPTION 'the payment has expired; start again' USING ERRCODE = '55000';
  END IF;
  v_at := clock_timestamp();
  UPDATE payment_intent i SET state = 'pending', provider_ref = p_provider_ref, redirect_url = p_redirect, version = i.version + 1, updated_at = v_at
   WHERE i.id = p_intent RETURNING * INTO v_i;
  PERFORM log_change(v_i, next_seq(v_i.id), v_at, 'sent-to-provider', 'api', v_person);
  RETURN QUERY SELECT v_i.version, v_i.state;
END $$;

-- For the relay (ADR-008), as for cases and appointments (migration 1766275200000).
CREATE FUNCTION payments.claim_outbox(p_limit integer, p_lease_seconds integer)
  RETURNS TABLE (id bigint, event_type text, aggregate_id uuid, seq integer, payload jsonb, created_at timestamptz)
  LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, payments AS $$
  WITH c AS (
    SELECT o.id FROM outbox o
     WHERE o.published_at IS NULL AND (o.claimed_until IS NULL OR o.claimed_until < now())
     ORDER BY o.id LIMIT least(greatest(p_limit, 1), 1000) FOR UPDATE SKIP LOCKED),
  u AS (
    UPDATE outbox o SET claimed_until = now() + make_interval(secs => least(greatest(p_lease_seconds, 5), 3600)), attempts = o.attempts + 1
      FROM c WHERE o.id = c.id
    RETURNING o.id, o.event_type, o.intent_id, o.seq, o.payload, o.created_at)
  SELECT u.id, u.event_type, u.intent_id, u.seq, u.payload, u.created_at FROM u ORDER BY u.id
$$;

CREATE FUNCTION payments.outbox_published(p_ids bigint[]) RETURNS integer
  LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, payments AS $$
  WITH u AS (UPDATE outbox o SET published_at = now(), claimed_until = NULL WHERE o.id = ANY (p_ids) AND o.published_at IS NULL RETURNING 1)
  SELECT count(*)::integer FROM u
$$;

REVOKE ALL ON FUNCTION payments.log_change(payments.payment_intent, integer, timestamptz, text, text, uuid), payments.next_seq(uuid),
  payments.create_intent(uuid, uuid, uuid, text, text, text, bigint, text, text, text, uuid, text, integer),
  payments.set_redirect(uuid, text, text), payments.claim_outbox(integer, integer), payments.outbox_published(bigint[]) FROM PUBLIC;
GRANT USAGE ON SCHEMA payments TO civora_core_app;
GRANT SELECT ON payments.payment_intent, payments.payment_event TO civora_core_app;
GRANT EXECUTE ON FUNCTION payments.current_person(), payments.current_tenant(), payments.utc_text(timestamptz),
  payments.create_intent(uuid, uuid, uuid, text, text, text, bigint, text, text, text, uuid, text, integer),
  payments.set_redirect(uuid, text, text), payments.claim_outbox(integer, integer), payments.outbox_published(bigint[]) TO civora_core_app;

-- Down Migration
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM payments.payment_intent) THEN
    RAISE EXCEPTION 'payment intents exist; going below Phase 8 week 1 would lose them' USING ERRCODE = '55000';
  END IF;
END $$;
DROP SCHEMA payments CASCADE;
