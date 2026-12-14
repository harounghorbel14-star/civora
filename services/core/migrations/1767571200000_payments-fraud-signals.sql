-- Up Migration
-- Phase 8, week 6 (P8-SEC4; docs/phase-8/01 §7): fraud alerts. Built against a SIMULATED provider only (founder decision
-- P8-DEC1 (a)): no money moves.
--   - A check (payments.fraud_check, run by the core's timer for the system) counts, over a window that ends now, the
--     payment attempts started and the attempts the provider declined: per person at an institution, and per
--     institution. Above a threshold it records a signal, with the attempts it counted (the latest 50). The thresholds and
--     the window are the caller's: PROPOSED DEFAULTS in the core until the founder answers Q8-8 with the first institution.
--   - A person is counted at one institution only: a signal never shows an institution what the person did at another.
--   - One signal per rule and subject (a person at an institution, or an institution) per window: while the count stays
--     above the threshold, the next signal comes once the last one's window has passed.
--   - Per card reference (Q8-8) is not built: CIVORA never sees card data (P8-SEC1), and a card reference from the
--     provider (a fingerprint of the card) needs a real provider's interface (F-01 to F-03).
--   - Signals and their attempts are written once (append-only). Read by the institution's finance staff once the API has
--     authorised them (Cedar payment-alerts:view): row-level security on the institution and on that authorisation, as
--     for reconciliation (migration 1767398400000).
--   - A signal says something may be wrong; it blocks nothing. What to do is in the runbook (docs/phase-8/01 §7.3).

CREATE TABLE payments.fraud_signal (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL,
  provider      text NOT NULL CHECK (provider ~ '^[a-z][a-z0-9-]{1,31}$'),
  rule          text NOT NULL CHECK (rule IN ('attempts-per-person', 'declines-per-person', 'attempts-per-institution', 'declines-per-institution')),
  -- The person, for a per-person rule (their pseudonymous id in iam; never a name or a card).
  payer_id      uuid,
  window_start  timestamptz NOT NULL,
  window_end    timestamptz NOT NULL,
  observed      integer NOT NULL,
  threshold     integer NOT NULL CHECK (threshold BETWEEN 1 AND 100000),
  created_at    timestamptz NOT NULL,
  CONSTRAINT fraud_signal_subject CHECK ((rule IN ('attempts-per-person', 'declines-per-person')) = (payer_id IS NOT NULL)),
  CONSTRAINT fraud_signal_window CHECK (window_end > window_start),
  CONSTRAINT fraud_signal_above CHECK (observed > threshold)
);
COMMENT ON TABLE payments.fraud_signal IS 'P8-SEC4. A count of payment attempts or declines above a threshold (PROPOSED pending Q8-8), per person at an institution or per institution, over a window. Append-only. Simulated provider only (P8-DEC1 (a)).';
CREATE INDEX fraud_signal_tenant_created ON payments.fraud_signal (tenant_id, created_at DESC);
CREATE INDEX fraud_signal_subject_window ON payments.fraud_signal (tenant_id, provider, rule, payer_id, window_end DESC);

-- The attempts a signal counted (at most 50, the latest), as they were when it was raised.
CREATE TABLE payments.fraud_signal_payment (
  signal_id   uuid NOT NULL REFERENCES payments.fraud_signal (id),
  intent_id   uuid NOT NULL REFERENCES payments.payment_intent (id),
  reference   text NOT NULL,
  case_id     uuid NOT NULL,
  state       text NOT NULL,
  started_at  timestamptz NOT NULL,
  PRIMARY KEY (signal_id, intent_id)
);
COMMENT ON TABLE payments.fraud_signal_payment IS 'The payment attempts a fraud signal counted (at most 50, the latest), as they were then. Append-only. No card data.';

CREATE TRIGGER fraud_signal_append_only BEFORE UPDATE OR DELETE ON payments.fraud_signal FOR EACH ROW EXECUTE FUNCTION payments.refuse_change();
CREATE TRIGGER fraud_signal_no_truncate BEFORE TRUNCATE ON payments.fraud_signal FOR EACH STATEMENT EXECUTE FUNCTION payments.refuse_change();
CREATE TRIGGER fraud_signal_payment_append_only BEFORE UPDATE OR DELETE ON payments.fraud_signal_payment FOR EACH ROW EXECUTE FUNCTION payments.refuse_change();
CREATE TRIGGER fraud_signal_payment_no_truncate BEFORE TRUNCATE ON payments.fraud_signal_payment FOR EACH STATEMENT EXECUTE FUNCTION payments.refuse_change();

-- The check counts declines by the time CIVORA recorded them.
CREATE INDEX payment_event_failed_at ON payments.payment_event (at) WHERE kind = 'failed';

COMMENT ON FUNCTION payments.authorised_ledger() IS
  'The institution whose finance records the API authorised a member of its finance staff to read in this transaction (Cedar reconciliation:view, or payment-alerts:view from Phase 8 week 6), or null.';

ALTER TABLE payments.fraud_signal         ENABLE ROW LEVEL SECURITY;
ALTER TABLE payments.fraud_signal_payment ENABLE ROW LEVEL SECURITY;
CREATE POLICY fraud_signal_visible_to_finance ON payments.fraud_signal FOR SELECT USING (
  payments.current_person() IS NOT NULL AND payments.current_tenant() IS NOT NULL
  AND tenant_id = payments.current_tenant() AND tenant_id = payments.authorised_ledger());
CREATE POLICY fraud_signal_payment_visible ON payments.fraud_signal_payment FOR SELECT
  USING (EXISTS (SELECT 1 FROM payments.fraud_signal s WHERE s.id = fraud_signal_payment.signal_id));

-- The check, for the system (42501 for a person or an institution). p_limits: the window in seconds (300 to 86400) and
-- the four thresholds (1 to 100000), all required and nothing else; 22023 otherwise. p_now: the end of the window, within
-- a day of the database's clock. Serialised per provider (an advisory lock), so that replicas checking at once do not
-- raise a signal twice. Returns the signals it recorded.
CREATE FUNCTION payments.fraud_check(p_provider text, p_now timestamptz, p_limits jsonb)
  RETURNS TABLE (signal uuid, rule text, tenant_id uuid, observed integer, threshold integer)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, payments AS $$
DECLARE
  c_rules CONSTANT text[] := ARRAY['attempts-per-person', 'declines-per-person', 'attempts-per-institution', 'declines-per-institution'];
  v_win   integer;
  v_from  timestamptz;
  v_rule  text;
  v_max   integer;
  v_hit   record;
  v_id    uuid;
BEGIN
  IF current_person() IS NOT NULL OR current_tenant() IS NOT NULL THEN
    RAISE EXCEPTION 'for the system' USING ERRCODE = '42501';
  END IF;
  IF p_provider IS NULL OR p_provider !~ '^[a-z][a-z0-9-]{1,31}$' OR p_now IS NULL
     OR p_now NOT BETWEEN now() - interval '1 day' AND now() + interval '5 minutes' THEN
    RAISE EXCEPTION 'a provider, and the end of the window within a day of now' USING ERRCODE = '22023';
  END IF;
  IF p_limits IS NULL OR jsonb_typeof(p_limits) IS DISTINCT FROM 'object'
     OR EXISTS (SELECT 1 FROM jsonb_object_keys(p_limits) k WHERE k <> ALL (c_rules || 'window'::text)) THEN
    RAISE EXCEPTION 'the window and the four thresholds, and nothing else' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(p_limits -> 'window') IS DISTINCT FROM 'number' OR (p_limits ->> 'window') !~ '^[0-9]{3,5}$' THEN
    RAISE EXCEPTION 'a window of 300 to 86400 seconds' USING ERRCODE = '22023';
  END IF;
  v_win := (p_limits ->> 'window')::integer;
  IF v_win NOT BETWEEN 300 AND 86400 THEN
    RAISE EXCEPTION 'a window of 300 to 86400 seconds' USING ERRCODE = '22023';
  END IF;
  FOREACH v_rule IN ARRAY c_rules LOOP
    IF jsonb_typeof(p_limits -> v_rule) IS DISTINCT FROM 'number' OR (p_limits ->> v_rule) !~ '^[0-9]{1,6}$' THEN
      RAISE EXCEPTION 'a threshold of 1 to 100000 for %', v_rule USING ERRCODE = '22023';
    END IF;
    IF (p_limits ->> v_rule)::integer NOT BETWEEN 1 AND 100000 THEN
      RAISE EXCEPTION 'a threshold of 1 to 100000 for %', v_rule USING ERRCODE = '22023';
    END IF;
  END LOOP;
  v_from := p_now - make_interval(secs => v_win);
  PERFORM pg_advisory_xact_lock(hashtext('payments.fraud_check'), hashtext(p_provider));

  FOREACH v_rule IN ARRAY c_rules LOOP
    v_max := (p_limits ->> v_rule)::integer;
    FOR v_hit IN
      -- The attempts counted: started in the window (attempts), or declined by the provider in it (declines).
      WITH counted AS (
        SELECT i.id, i.tenant_id, i.payer_id, i.created_at AS at
          FROM payment_intent i
         WHERE v_rule LIKE 'attempts-%' AND i.provider = p_provider AND i.created_at > v_from AND i.created_at <= p_now
        UNION ALL
        SELECT i.id, i.tenant_id, i.payer_id, max(e.at)
          FROM payment_event e JOIN payment_intent i ON i.id = e.intent_id
         WHERE v_rule LIKE 'declines-%' AND e.kind = 'failed' AND e.at > v_from AND e.at <= p_now AND i.provider = p_provider
         GROUP BY i.id
      )
      SELECT c.tenant_id AS tenant, CASE WHEN v_rule LIKE '%-per-person' THEN c.payer_id END AS payer, count(*)::integer AS n,
             (array_agg(c.id ORDER BY c.at DESC, c.id))[1:50] AS ids
        FROM counted c
       GROUP BY 1, 2
      HAVING count(*) > v_max
       ORDER BY 1, 2
    LOOP
      -- One signal per rule and subject per window.
      CONTINUE WHEN EXISTS (SELECT 1 FROM fraud_signal s
                             WHERE s.tenant_id = v_hit.tenant AND s.provider = p_provider AND s.rule = v_rule
                               AND s.payer_id IS NOT DISTINCT FROM v_hit.payer AND s.window_end > v_from);
      v_id := gen_random_uuid();
      INSERT INTO fraud_signal (id, tenant_id, provider, rule, payer_id, window_start, window_end, observed, threshold, created_at)
      VALUES (v_id, v_hit.tenant, p_provider, v_rule, v_hit.payer, v_from, p_now, v_hit.n, v_max, now());
      INSERT INTO fraud_signal_payment (signal_id, intent_id, reference, case_id, state, started_at)
      SELECT v_id, i.id, i.reference, i.case_id, i.state, i.created_at FROM payment_intent i WHERE i.id = ANY (v_hit.ids);
      signal := v_id; rule := v_rule; tenant_id := v_hit.tenant; observed := v_hit.n; threshold := v_max;
      RETURN NEXT;
    END LOOP;
  END LOOP;
END $$;
COMMENT ON FUNCTION payments.fraud_check(text, timestamptz, jsonb) IS
  'P8-SEC4. Records the fraud signals of a window that ends at p_now (for the system). Thresholds: PROPOSED pending Q8-8.';

REVOKE ALL ON FUNCTION payments.fraud_check(text, timestamptz, jsonb) FROM PUBLIC;
GRANT SELECT ON payments.fraud_signal, payments.fraud_signal_payment TO civora_core_app;
GRANT EXECUTE ON FUNCTION payments.fraud_check(text, timestamptz, jsonb) TO civora_core_app;

-- Down Migration
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM payments.fraud_signal) THEN
    RAISE EXCEPTION 'fraud signals exist; going below Phase 8 week 6 would lose them' USING ERRCODE = '55000';
  END IF;
END $$;
DROP FUNCTION payments.fraud_check(text, timestamptz, jsonb);
DROP TABLE payments.fraud_signal_payment;
DROP TABLE payments.fraud_signal;
DROP INDEX payments.payment_event_failed_at;
COMMENT ON FUNCTION payments.authorised_ledger() IS
  'The institution whose reconciliation the API authorised a member of its finance staff to read in this transaction (Cedar reconciliation:view), or null.';
