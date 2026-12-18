-- Up Migration
-- Phase 9, week 1 (P9-DB1, P9-API1, P9-F3; docs/phase-9/02 §3): a person, or an agent under a mandate, follows a claim
-- at a social fund. The integrations module's own schema (ADR-001); built against a SIMULATED fund only (registers S-01
-- to S-03 NOT STARTED, class 3). CIVORA shows what the fund reports and decides nothing.
--   - The claim's holder is the subscription's person. An agent who follows a claim for a principal under a mandate is
--     recorded as its creator, with the mandate; the API has decided with Cedar and recorded the use in the mandate's log
--     (identity-access, P3-AC3) before it sets app.integrations_principal for the transaction. The holder check the
--     person typed is never stored: the fund answers with an opaque handle, kept instead.
--   - Follow attempts are counted per actor: ten that did not find a claim in an hour, and the actor must wait
--     (PROPOSED). The holder check is short, so this is what stops it being guessed (docs/phase-9/02 §3.2).
--   - At most twenty claims followed at once per person (PROPOSED).
-- Writes go only through the SECURITY DEFINER functions below, with the caller in transaction-local settings.

CREATE SCHEMA integrations;

CREATE FUNCTION integrations.current_person() RETURNS uuid LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT nullif(current_setting('app.person_id', true), '')::uuid $$;
-- The principal the caller acts for under a mandate, set by the API after the mandate check; null otherwise.
CREATE FUNCTION integrations.acting_for() RETURNS uuid LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT nullif(current_setting('app.integrations_principal', true), '')::uuid $$;
-- Whose claims the request reads or changes: the principal when acting under a mandate, the caller otherwise.
CREATE FUNCTION integrations.claim_holder() RETURNS uuid LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT coalesce(integrations.acting_for(), integrations.current_person()) $$;

-- P9-DB1.
CREATE TABLE integrations.status_subscription (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  person_id       uuid NOT NULL,
  created_by      uuid NOT NULL,
  mandate_id      uuid,
  port            text NOT NULL DEFAULT 'StatusFeed' CHECK (port = 'StatusFeed'),
  fund            text NOT NULL CHECK (fund ~ '^[a-z][a-z0-9-]{1,31}$'),
  provider        text NOT NULL CHECK (provider ~ '^[a-z][a-z0-9-]{1,31}$'),
  mode            text NOT NULL CHECK (mode IN ('simulated', 'sandbox', 'production')),
  claim_reference text NOT NULL CHECK (claim_reference ~ '^[A-Za-z0-9][A-Za-z0-9/._-]{0,63}$'),
  handle          text NOT NULL CHECK (length(handle) BETWEEN 1 AND 200),
  status          text NOT NULL CHECK (status IN ('received', 'under-review', 'action-needed', 'approved', 'paid', 'rejected')),
  status_at       timestamptz NOT NULL,
  history         jsonb NOT NULL CHECK (jsonb_typeof(history) = 'array' AND jsonb_array_length(history) BETWEEN 1 AND 50),
  amount          bigint CHECK (amount BETWEEN 0 AND 100000000000),
  currency        text CHECK (currency ~ '^[A-Z]{3}$'),
  action          text CHECK (action ~ '^[a-z][a-z-]{1,31}$'),
  -- When the fund last answered for this claim, and the last time it did not (null once it answers again).
  checked_at      timestamptz NOT NULL,
  last_error      text CHECK (last_error IN ('not-found', 'unavailable')),
  created_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
  ended_at        timestamptz,
  ended_by        uuid,
  CHECK ((mandate_id IS NULL) = (created_by = person_id)),
  CHECK ((amount IS NULL) = (currency IS NULL)),
  CHECK (action IS NULL OR status = 'action-needed'),
  CHECK ((ended_at IS NULL) = (ended_by IS NULL))
);
COMMENT ON TABLE integrations.status_subscription IS 'P9-DB1. A claim at a social fund that a person follows, or that an agent follows for them under a mandate. Statuses as the fund reported them (simulated only: registers S-01 to S-03 NOT STARTED). The holder check is never stored.';
COMMENT ON COLUMN integrations.status_subscription.person_id IS 'The claim''s holder (an iam person, by reference; ADR-001, never joined).';
COMMENT ON COLUMN integrations.status_subscription.mandate_id IS 'The mandate an agent acted under (an iam mandate, by reference); null when the holder followed the claim.';
COMMENT ON COLUMN integrations.status_subscription.handle IS 'The fund''s opaque handle for the claim, given after the holder check.';
CREATE UNIQUE INDEX status_subscription_once ON integrations.status_subscription (person_id, fund, claim_reference) WHERE ended_at IS NULL;
CREATE INDEX ON integrations.status_subscription (person_id) WHERE ended_at IS NULL;

CREATE TABLE integrations.follow_attempt (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id  uuid NOT NULL,
  at        timestamptz NOT NULL DEFAULT clock_timestamp(),
  outcome   text NOT NULL DEFAULT 'pending' CHECK (outcome IN ('pending', 'found', 'not-found', 'unavailable'))
);
COMMENT ON TABLE integrations.follow_attempt IS 'Follow attempts per actor, for the limit on guessing a holder check (PROPOSED: ten that do not find a claim per hour). Kept 24 hours.';
CREATE INDEX ON integrations.follow_attempt (actor_id, at);

ALTER TABLE integrations.status_subscription ENABLE ROW LEVEL SECURITY;
ALTER TABLE integrations.follow_attempt ENABLE ROW LEVEL SECURITY;
-- The holder, or an agent for them once the API checked the mandate. Ended subscriptions stay visible to no one here.
CREATE POLICY subscription_visible ON integrations.status_subscription FOR SELECT
  USING (person_id = integrations.claim_holder() AND ended_at IS NULL);
-- No policy on follow_attempt: the application role reaches it only through the functions.

-- Starts a follow attempt for the caller; null when the caller has had ten that did not find a claim in the past hour.
CREATE FUNCTION integrations.begin_follow() RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, integrations AS $$
DECLARE
  v_me uuid := current_person();
  v_id uuid;
BEGIN
  IF v_me IS NULL THEN RAISE EXCEPTION 'no authenticated person' USING ERRCODE = '42501'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('integrations.follow:' || v_me::text, 0));
  DELETE FROM follow_attempt WHERE actor_id = v_me AND at < clock_timestamp() - interval '24 hours';
  -- A pending attempt counts until it ends, so parallel requests cannot pass the limit together.
  IF (SELECT count(*) FROM follow_attempt WHERE actor_id = v_me AND outcome IN ('pending', 'not-found')
        AND at > clock_timestamp() - interval '1 hour') >= 10 THEN
    RETURN NULL;
  END IF;
  INSERT INTO follow_attempt (actor_id) VALUES (v_me) RETURNING id INTO v_id;
  RETURN v_id;
END $$;

-- Ends a follow attempt that did not find a claim, or that the fund did not answer.
CREATE FUNCTION integrations.end_follow(p_attempt uuid, p_outcome text) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, integrations AS $$
BEGIN
  IF p_outcome NOT IN ('not-found', 'unavailable') THEN RAISE EXCEPTION 'unknown outcome' USING ERRCODE = '22023'; END IF;
  UPDATE follow_attempt SET outcome = p_outcome WHERE id = p_attempt AND actor_id = current_person() AND outcome = 'pending';
END $$;

-- The fund found the claim: the caller (or the principal they act for) follows it. Returns the subscription and whether
-- it is new; a claim already followed is refreshed instead. P9002 at the limit of followed claims.
CREATE FUNCTION integrations.follow_claim(p_attempt uuid, p_mandate uuid, p_fund text, p_provider text, p_mode text, p_reference text,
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

-- What the fund answered for a followed claim the caller may see: a new state, or an error (the stored state is kept).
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

-- Stops following a claim (the holder, or an agent for them).
CREATE FUNCTION integrations.unfollow_claim(p_id uuid) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, integrations AS $$
BEGIN
  IF current_person() IS NULL THEN RAISE EXCEPTION 'no authenticated person' USING ERRCODE = '42501'; END IF;
  UPDATE status_subscription SET ended_at = clock_timestamp(), ended_by = current_person(), updated_at = clock_timestamp()
   WHERE id = p_id AND person_id = claim_holder() AND ended_at IS NULL;
  RETURN FOUND;
END $$;

REVOKE ALL ON FUNCTION integrations.begin_follow(), integrations.end_follow(uuid, text),
  integrations.follow_claim(uuid, uuid, text, text, text, text, text, text, timestamptz, jsonb, bigint, text, text),
  integrations.record_status(uuid, text, timestamptz, jsonb, bigint, text, text, text), integrations.unfollow_claim(uuid) FROM PUBLIC;
GRANT USAGE ON SCHEMA integrations TO civora_core_app;
GRANT SELECT ON integrations.status_subscription TO civora_core_app;
GRANT EXECUTE ON FUNCTION integrations.current_person(), integrations.acting_for(), integrations.claim_holder(), integrations.begin_follow(),
  integrations.end_follow(uuid, text),
  integrations.follow_claim(uuid, uuid, text, text, text, text, text, text, timestamptz, jsonb, bigint, text, text),
  integrations.record_status(uuid, text, timestamptz, jsonb, bigint, text, text, text), integrations.unfollow_claim(uuid) TO civora_core_app;

-- Down Migration
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM integrations.status_subscription) THEN
    RAISE EXCEPTION 'followed claims exist; going below Phase 9 week 1 would lose them' USING ERRCODE = '55000';
  END IF;
END $$;
DROP SCHEMA integrations CASCADE;
