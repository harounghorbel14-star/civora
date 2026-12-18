-- Up Migration
-- Phase 9, week 2 (P9-F1, P9-F2, P9-D1; docs/phase-9/05): the changes of a followed claim, as CIVORA sees them, and who
-- is told. SIMULATED fund only (registers S-01 to S-03 NOT STARTED, class 3).
--   - integrations.status_change: every change of a followed claim's state CIVORA has seen, oldest first, and where it
--     saw it (when it was followed, a person's refresh, the scheduled read, the fund's signed callback). Append-only. The
--     holder (or an agent for them, once the API checked the mandate) reads it while the claim is followed.
--   - integrations.outbox (ADR-008): a change of status or of the action the fund asks for is told to the holder, and to
--     the agent who followed the claim for them while that agent's mandate still covers it (the API decides; the database
--     cannot read iam). One event per recipient. Payload: references and the state only; no names, no contact details,
--     never the holder check or the handle.
--   - An answer older than the stored one (a late callback) changes nothing.
--   - The scheduled read takes claims not checked for a while (PROPOSED: six hours), skipping those ended, paid or
--     rejected, with a lease so that several instances share the work. The fund's callbacks are applied once per event
--     (the provider's event id), and the event ids are kept 30 days (PROPOSED).

ALTER TABLE integrations.status_subscription ADD COLUMN read_claimed_until timestamptz;
CREATE INDEX ON integrations.status_subscription (fund, handle) WHERE ended_at IS NULL;
CREATE INDEX ON integrations.status_subscription (checked_at) WHERE ended_at IS NULL;

CREATE FUNCTION integrations.refuse_change() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = '42501';
END $$;

-- P9-F1.
CREATE TABLE integrations.status_change (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  subscription_id uuid NOT NULL REFERENCES integrations.status_subscription (id),
  person_id       uuid NOT NULL,
  status          text NOT NULL CHECK (status IN ('received', 'under-review', 'action-needed', 'approved', 'paid', 'rejected')),
  status_at       timestamptz NOT NULL,
  action          text CHECK (action ~ '^[a-z][a-z-]{1,31}$'),
  amount          bigint CHECK (amount BETWEEN 0 AND 100000000000),
  currency        text CHECK (currency ~ '^[A-Z]{3}$'),
  source          text NOT NULL CHECK (source IN ('follow', 'refresh', 'read', 'callback')),
  seen_at         timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((amount IS NULL) = (currency IS NULL)),
  CHECK (action IS NULL OR status = 'action-needed')
);
COMMENT ON TABLE integrations.status_change IS 'P9-F1. Each change of a followed claim''s state that CIVORA saw, and where: follow, refresh (a person''s list), read (the scheduled read), callback (the fund''s signed callback). Append-only.';
CREATE INDEX ON integrations.status_change (subscription_id, id);
CREATE TRIGGER status_change_append_only BEFORE UPDATE OR DELETE ON integrations.status_change FOR EACH ROW EXECUTE FUNCTION integrations.refuse_change();
CREATE TRIGGER status_change_no_truncate BEFORE TRUNCATE ON integrations.status_change FOR EACH STATEMENT EXECUTE FUNCTION integrations.refuse_change();

CREATE TABLE integrations.outbox (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_type      text NOT NULL CHECK (event_type = 'claim.status-changed'),
  subscription_id uuid NOT NULL,
  seq             integer NOT NULL,
  payload         jsonb NOT NULL CHECK (length(payload::text) <= 2000),
  created_at      timestamptz NOT NULL DEFAULT now(),
  published_at    timestamptz,
  claimed_until   timestamptz,
  attempts        integer NOT NULL DEFAULT 0
);
COMMENT ON TABLE integrations.outbox IS 'Transactional outbox (ADR-008). One event per recipient of a claim''s change. Payload: subscription, recipient and their role, fund, claim reference, status, date, action, amount and currency. No names, no contact details, no holder check, no handle.';
CREATE INDEX ON integrations.outbox (id) WHERE published_at IS NULL;

CREATE TABLE integrations.callback_event (
  provider    text NOT NULL CHECK (provider ~ '^[a-z][a-z0-9-]{1,31}$'),
  event_id    text NOT NULL CHECK (event_id ~ '^[A-Za-z0-9._:-]{8,128}$'),
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  claims      integer NOT NULL DEFAULT 0,
  PRIMARY KEY (provider, event_id)
);
COMMENT ON TABLE integrations.callback_event IS 'The fund callbacks already applied, by the provider''s event id, so a callback delivered again changes nothing. Kept 30 days (PROPOSED).';

ALTER TABLE integrations.status_change ENABLE ROW LEVEL SECURITY;
ALTER TABLE integrations.outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE integrations.callback_event ENABLE ROW LEVEL SECURITY;
-- A change is visible with its followed claim (whose own policy names the holder and hides ended claims).
CREATE POLICY change_visible ON integrations.status_change FOR SELECT
  USING (person_id = integrations.claim_holder()
    AND EXISTS (SELECT 1 FROM integrations.status_subscription s WHERE s.id = subscription_id));
-- No policy on the outbox or the callback events: the application role reaches them only through the functions.

-- Applies a state the fund gave for a followed claim. Not callable by the application role: the functions below check
-- who may apply it. Returns 'changed', 'unchanged', 'older' (an answer older than the stored one) or 'not-found'.
CREATE FUNCTION integrations.apply_state(p_id uuid, p_source text, p_status text, p_status_at timestamptz, p_history jsonb,
    p_amount bigint, p_currency text, p_action text, p_notify boolean, p_notify_agent boolean) RETURNS text
  LANGUAGE plpgsql SET search_path = pg_catalog, integrations AS $$
DECLARE
  s status_subscription;
  v_seq integer;
  v_payload jsonb;
BEGIN
  SELECT * INTO s FROM status_subscription WHERE id = p_id AND ended_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not-found'; END IF;
  IF p_status_at < s.status_at THEN
    UPDATE status_subscription SET checked_at = clock_timestamp(), last_error = NULL, read_claimed_until = NULL, updated_at = clock_timestamp()
     WHERE id = p_id;
    RETURN 'older';
  END IF;
  UPDATE status_subscription SET status = p_status, status_at = p_status_at, history = p_history, amount = p_amount, currency = p_currency,
    action = p_action, checked_at = clock_timestamp(), last_error = NULL, read_claimed_until = NULL, updated_at = clock_timestamp()
   WHERE id = p_id;
  IF s.status = p_status AND s.status_at = p_status_at AND s.action IS NOT DISTINCT FROM p_action AND s.amount IS NOT DISTINCT FROM p_amount THEN
    RETURN 'unchanged';
  END IF;
  INSERT INTO status_change (subscription_id, person_id, status, status_at, action, amount, currency, source)
  VALUES (p_id, s.person_id, p_status, p_status_at, p_action, p_amount, p_currency, p_source);
  -- Told when the status or the action asked for changed; not when the claim is first followed (the person sees it then).
  IF p_notify AND (s.status <> p_status OR s.action IS DISTINCT FROM p_action) THEN
    v_seq := (SELECT count(*) FROM status_change c WHERE c.subscription_id = p_id);
    v_payload := jsonb_strip_nulls(jsonb_build_object('subscriptionId', p_id, 'fund', s.fund, 'reference', s.claim_reference,
      'status', p_status, 'previousStatus', s.status, 'statusAt', p_status_at, 'action', p_action, 'amount', p_amount, 'currency', p_currency,
      'holderId', s.person_id, 'seq', v_seq));
    INSERT INTO outbox (event_type, subscription_id, seq, payload)
    VALUES ('claim.status-changed', p_id, v_seq, v_payload || jsonb_build_object('recipientId', s.person_id, 'role', 'holder'));
    IF p_notify_agent AND s.created_by <> s.person_id THEN
      INSERT INTO outbox (event_type, subscription_id, seq, payload)
      VALUES ('claim.status-changed', p_id, v_seq, v_payload || jsonb_build_object('recipientId', s.created_by, 'role', 'agent'));
    END IF;
  END IF;
  RETURN 'changed';
END $$;

-- follow_claim (week 1) as before, and the first state is the first change seen; a refresh on following again is applied
-- like any other answer, without telling anyone (the person sees it then).
CREATE OR REPLACE FUNCTION integrations.follow_claim(p_attempt uuid, p_mandate uuid, p_fund text, p_provider text, p_mode text, p_reference text,
    p_handle text, p_status text, p_status_at timestamptz, p_history jsonb, p_amount bigint, p_currency text, p_action text)
  RETURNS TABLE (id uuid, created boolean)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, integrations AS $$
#variable_conflict use_column
DECLARE
  v_me uuid := current_person();
  v_holder uuid := claim_holder();
  v_id uuid;
BEGIN
  IF v_me IS NULL THEN RAISE EXCEPTION 'no authenticated person' USING ERRCODE = '42501'; END IF;
  IF (acting_for() IS NULL) <> (p_mandate IS NULL) OR acting_for() = v_me THEN
    RAISE EXCEPTION 'a mandate goes with acting for a principal, and only then' USING ERRCODE = '42501';
  END IF;
  UPDATE follow_attempt SET outcome = 'found' WHERE follow_attempt.id = p_attempt AND actor_id = v_me AND outcome = 'pending';
  IF NOT FOUND THEN RAISE EXCEPTION 'no pending follow attempt' USING ERRCODE = '55000'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('integrations.holder:' || v_holder::text, 0));
  SELECT s.id INTO v_id FROM status_subscription s
   WHERE s.person_id = v_holder AND s.fund = p_fund AND s.claim_reference = p_reference AND s.ended_at IS NULL FOR UPDATE;
  IF FOUND THEN
    UPDATE status_subscription s SET handle = p_handle, provider = p_provider, mode = p_mode WHERE s.id = v_id;
    PERFORM apply_state(v_id, 'follow', p_status, p_status_at, p_history, p_amount, p_currency, p_action, false, false);
    RETURN QUERY SELECT v_id, false;
    RETURN;
  END IF;
  IF (SELECT count(*) FROM status_subscription s WHERE s.person_id = v_holder AND s.ended_at IS NULL) >= 20 THEN
    RAISE EXCEPTION 'too many claims followed' USING ERRCODE = 'P9002';
  END IF;
  INSERT INTO status_subscription (person_id, created_by, mandate_id, fund, provider, mode, claim_reference, handle, status, status_at,
      history, amount, currency, action, checked_at)
  VALUES (v_holder, v_me, p_mandate, p_fund, p_provider, p_mode, p_reference, p_handle, p_status, p_status_at, p_history, p_amount,
      p_currency, p_action, clock_timestamp())
  RETURNING status_subscription.id INTO v_id;
  INSERT INTO status_change (subscription_id, person_id, status, status_at, action, amount, currency, source)
  VALUES (v_id, v_holder, p_status, p_status_at, p_action, p_amount, p_currency, 'follow');
  RETURN QUERY SELECT v_id, true;
END $$;

-- What the fund answered for a followed claim the caller may see (a person's list): a new state, or an error (the stored
-- state is kept). p_notify_agent: whether the agent who followed the claim is still to be told (the API checked their
-- mandate). Replaces week 1's record_status.
DROP FUNCTION integrations.record_status(uuid, text, timestamptz, jsonb, bigint, text, text, text);
CREATE FUNCTION integrations.record_status(p_id uuid, p_status text, p_status_at timestamptz, p_history jsonb, p_amount bigint,
    p_currency text, p_action text, p_error text, p_notify_agent boolean DEFAULT false) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, integrations AS $$
BEGIN
  IF current_person() IS NULL THEN RAISE EXCEPTION 'no authenticated person' USING ERRCODE = '42501'; END IF;
  PERFORM 1 FROM status_subscription WHERE id = p_id AND person_id = claim_holder() AND ended_at IS NULL;
  IF NOT FOUND THEN RETURN false; END IF;
  IF p_error IS NOT NULL THEN
    UPDATE status_subscription SET last_error = p_error, updated_at = clock_timestamp() WHERE id = p_id;
    RETURN true;
  END IF;
  RETURN apply_state(p_id, 'refresh', p_status, p_status_at, p_history, p_amount, p_currency, p_action, true, p_notify_agent) <> 'not-found';
END $$;

-- The scheduled read (no person: the service runs it). Takes claims not checked for p_after_seconds, not ended, paid or
-- rejected, oldest check first, for a lease; another instance skips them meanwhile.
CREATE FUNCTION integrations.claim_due_reads(p_limit integer, p_after_seconds integer, p_lease_seconds integer)
  RETURNS TABLE (id uuid, fund text, provider text, handle text, person_id uuid, created_by uuid, mandate_id uuid)
  LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, integrations AS $$
  WITH c AS (
    SELECT s.id FROM status_subscription s
     WHERE s.ended_at IS NULL AND s.status NOT IN ('paid', 'rejected')
       AND s.checked_at < clock_timestamp() - make_interval(secs => greatest(p_after_seconds, 0))
       AND (s.read_claimed_until IS NULL OR s.read_claimed_until < clock_timestamp())
     ORDER BY s.checked_at LIMIT least(greatest(p_limit, 1), 500) FOR UPDATE SKIP LOCKED),
  u AS (
    UPDATE status_subscription s SET read_claimed_until = clock_timestamp() + make_interval(secs => least(greatest(p_lease_seconds, 5), 3600))
      FROM c WHERE s.id = c.id
    RETURNING s.id, s.fund, s.provider, s.handle, s.person_id, s.created_by, s.mandate_id, s.checked_at)
  SELECT u.id, u.fund, u.provider, u.handle, u.person_id, u.created_by, u.mandate_id FROM u ORDER BY u.checked_at
$$;

-- The followed claims a fund's callback is about: those not ended with that fund and handle.
CREATE FUNCTION integrations.callback_targets(p_fund text, p_handle text)
  RETURNS TABLE (id uuid, person_id uuid, created_by uuid, mandate_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, integrations AS $$
  SELECT s.id, s.person_id, s.created_by, s.mandate_id FROM status_subscription s
   WHERE s.fund = p_fund AND s.handle = p_handle AND s.ended_at IS NULL
   ORDER BY s.created_at LIMIT 100
$$;

-- A callback's event, once: false when it was already applied. Event ids older than 30 days (PROPOSED) are forgotten.
CREATE FUNCTION integrations.accept_callback(p_provider text, p_event_id text) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, integrations AS $$
BEGIN
  DELETE FROM callback_event WHERE received_at < clock_timestamp() - interval '30 days';
  INSERT INTO callback_event (provider, event_id) VALUES (p_provider, p_event_id) ON CONFLICT DO NOTHING;
  RETURN FOUND;
END $$;

-- What the fund answered to the scheduled read or said in a callback (no person: the service runs it).
CREATE FUNCTION integrations.record_read(p_id uuid, p_source text, p_status text, p_status_at timestamptz, p_history jsonb,
    p_amount bigint, p_currency text, p_action text, p_error text, p_notify_agent boolean) RETURNS text
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, integrations AS $$
BEGIN
  IF p_source NOT IN ('read', 'callback') THEN RAISE EXCEPTION 'unknown source' USING ERRCODE = '22023'; END IF;
  IF p_error IS NOT NULL THEN
    UPDATE status_subscription SET last_error = p_error, read_claimed_until = NULL, updated_at = clock_timestamp()
     WHERE id = p_id AND ended_at IS NULL;
    RETURN CASE WHEN FOUND THEN 'error' ELSE 'not-found' END;
  END IF;
  RETURN apply_state(p_id, p_source, p_status, p_status_at, p_history, p_amount, p_currency, p_action, true, p_notify_agent);
END $$;

-- Counts the followed claims a callback changed (for the record of the event).
CREATE FUNCTION integrations.callback_applied(p_provider text, p_event_id text, p_claims integer) RETURNS void
  LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, integrations AS $$
  UPDATE callback_event SET claims = greatest(p_claims, 0) WHERE provider = p_provider AND event_id = p_event_id
$$;

CREATE FUNCTION integrations.claim_outbox(p_limit integer, p_lease_seconds integer)
  RETURNS TABLE (id bigint, event_type text, aggregate_id uuid, seq integer, payload jsonb, created_at timestamptz)
  LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, integrations AS $$
  WITH c AS (
    SELECT o.id FROM outbox o
     WHERE o.published_at IS NULL AND (o.claimed_until IS NULL OR o.claimed_until < now())
     ORDER BY o.id LIMIT least(greatest(p_limit, 1), 1000) FOR UPDATE SKIP LOCKED),
  u AS (
    UPDATE outbox o SET claimed_until = now() + make_interval(secs => least(greatest(p_lease_seconds, 5), 3600)), attempts = o.attempts + 1
      FROM c WHERE o.id = c.id
    RETURNING o.id, o.event_type, o.subscription_id, o.seq, o.payload, o.created_at)
  SELECT u.id, u.event_type, u.subscription_id, u.seq, u.payload, u.created_at FROM u ORDER BY u.id
$$;

CREATE FUNCTION integrations.outbox_published(p_ids bigint[]) RETURNS integer
  LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, integrations AS $$
  WITH u AS (UPDATE outbox o SET published_at = now(), claimed_until = NULL WHERE o.id = ANY (p_ids) AND o.published_at IS NULL RETURNING 1)
  SELECT count(*)::integer FROM u
$$;

REVOKE ALL ON FUNCTION integrations.apply_state(uuid, text, text, timestamptz, jsonb, bigint, text, text, boolean, boolean),
  integrations.record_status(uuid, text, timestamptz, jsonb, bigint, text, text, text, boolean),
  integrations.claim_due_reads(integer, integer, integer), integrations.callback_targets(text, text),
  integrations.accept_callback(text, text), integrations.record_read(uuid, text, text, timestamptz, jsonb, bigint, text, text, text, boolean),
  integrations.callback_applied(text, text, integer), integrations.claim_outbox(integer, integer), integrations.outbox_published(bigint[])
  FROM PUBLIC;
GRANT SELECT ON integrations.status_change TO civora_core_app;
GRANT EXECUTE ON FUNCTION integrations.record_status(uuid, text, timestamptz, jsonb, bigint, text, text, text, boolean),
  integrations.claim_due_reads(integer, integer, integer), integrations.callback_targets(text, text),
  integrations.accept_callback(text, text), integrations.record_read(uuid, text, text, timestamptz, jsonb, bigint, text, text, text, boolean),
  integrations.callback_applied(text, text, integer), integrations.claim_outbox(integer, integer), integrations.outbox_published(bigint[])
  TO civora_core_app;

-- Down Migration
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM integrations.status_change) OR EXISTS (SELECT 1 FROM integrations.outbox) THEN
    RAISE EXCEPTION 'claim changes exist; going below Phase 9 week 2 would lose them' USING ERRCODE = '55000';
  END IF;
END $$;
DROP FUNCTION integrations.outbox_published(bigint[]), integrations.claim_outbox(integer, integer),
  integrations.callback_applied(text, text, integer), integrations.record_read(uuid, text, text, timestamptz, jsonb, bigint, text, text, text, boolean),
  integrations.accept_callback(text, text), integrations.callback_targets(text, text), integrations.claim_due_reads(integer, integer, integer),
  integrations.record_status(uuid, text, timestamptz, jsonb, bigint, text, text, text, boolean);

CREATE OR REPLACE FUNCTION integrations.follow_claim(p_attempt uuid, p_mandate uuid, p_fund text, p_provider text, p_mode text, p_reference text,
    p_handle text, p_status text, p_status_at timestamptz, p_history jsonb, p_amount bigint, p_currency text, p_action text)
  RETURNS TABLE (id uuid, created boolean)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, integrations AS $$
#variable_conflict use_column
DECLARE
  v_me uuid := current_person();
  v_holder uuid := claim_holder();
  v_id uuid;
BEGIN
  IF v_me IS NULL THEN RAISE EXCEPTION 'no authenticated person' USING ERRCODE = '42501'; END IF;
  IF (acting_for() IS NULL) <> (p_mandate IS NULL) OR acting_for() = v_me THEN
    RAISE EXCEPTION 'a mandate goes with acting for a principal, and only then' USING ERRCODE = '42501';
  END IF;
  UPDATE follow_attempt SET outcome = 'found' WHERE follow_attempt.id = p_attempt AND actor_id = v_me AND outcome = 'pending';
  IF NOT FOUND THEN RAISE EXCEPTION 'no pending follow attempt' USING ERRCODE = '55000'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('integrations.holder:' || v_holder::text, 0));
  SELECT s.id INTO v_id FROM status_subscription s
   WHERE s.person_id = v_holder AND s.fund = p_fund AND s.claim_reference = p_reference AND s.ended_at IS NULL FOR UPDATE;
  IF FOUND THEN
    UPDATE status_subscription s SET handle = p_handle, provider = p_provider, mode = p_mode, status = p_status, status_at = p_status_at,
      history = p_history, amount = p_amount, currency = p_currency, action = p_action, checked_at = clock_timestamp(), last_error = NULL,
      updated_at = clock_timestamp()
     WHERE s.id = v_id;
    RETURN QUERY SELECT v_id, false;
    RETURN;
  END IF;
  IF (SELECT count(*) FROM status_subscription s WHERE s.person_id = v_holder AND s.ended_at IS NULL) >= 20 THEN
    RAISE EXCEPTION 'too many claims followed' USING ERRCODE = 'P9002';
  END IF;
  INSERT INTO status_subscription (person_id, created_by, mandate_id, fund, provider, mode, claim_reference, handle, status, status_at,
      history, amount, currency, action, checked_at)
  VALUES (v_holder, v_me, p_mandate, p_fund, p_provider, p_mode, p_reference, p_handle, p_status, p_status_at, p_history, p_amount,
      p_currency, p_action, clock_timestamp())
  RETURNING status_subscription.id INTO v_id;
  RETURN QUERY SELECT v_id, true;
END $$;

CREATE FUNCTION integrations.record_status(p_id uuid, p_status text, p_status_at timestamptz, p_history jsonb, p_amount bigint,
    p_currency text, p_action text, p_error text) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, integrations AS $$
BEGIN
  IF current_person() IS NULL THEN RAISE EXCEPTION 'no authenticated person' USING ERRCODE = '42501'; END IF;
  IF p_error IS NOT NULL THEN
    UPDATE status_subscription SET last_error = p_error, updated_at = clock_timestamp()
     WHERE id = p_id AND person_id = claim_holder() AND ended_at IS NULL;
  ELSE
    UPDATE status_subscription SET status = p_status, status_at = p_status_at, history = p_history, amount = p_amount, currency = p_currency,
      action = p_action, checked_at = clock_timestamp(), last_error = NULL, updated_at = clock_timestamp()
     WHERE id = p_id AND person_id = claim_holder() AND ended_at IS NULL;
  END IF;
  RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION integrations.record_status(uuid, text, timestamptz, jsonb, bigint, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION integrations.record_status(uuid, text, timestamptz, jsonb, bigint, text, text, text) TO civora_core_app;

DROP FUNCTION integrations.apply_state(uuid, text, text, timestamptz, jsonb, bigint, text, text, boolean, boolean);
DROP TABLE integrations.callback_event, integrations.outbox, integrations.status_change;
DROP FUNCTION integrations.refuse_change();
DROP INDEX integrations.status_subscription_checked_at_idx;
DROP INDEX integrations.status_subscription_fund_handle_idx;
ALTER TABLE integrations.status_subscription DROP COLUMN read_claimed_until;
