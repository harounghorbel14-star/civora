-- Up Migration
-- Phase 9 week 7: checking a diploma (P9-API3, P9-F5, P9-D4, P9-T3, P9-AC2; docs/phase-9/10).
--
-- 1. A verification link (P9-F5, P9-API3): the graduate makes a link for one diploma, chooses the claims it shows and
--    how long it works (PV-29); the cell keeps only the digest of its random token. Anyone holding the link sees the
--    diploma's state and the chosen claims (GET /v1/verify/{credentialId}); the graduate switches it off at any time.
-- 2. The graduate's log of checks (PV-30): each check by a link, and each presentation from the wallet to a registered
--    verifier, with its time and result (and the verifier's registered name); nothing about whoever opened a link.
-- 3. A copy bound to the graduate's wallet key (OpenID4VCI), for presentations from the wallet (OpenID4VP): the same
--    claims, the same status entry and the same expiry as the diploma, so suspending or revoking the diploma reaches
--    every copy (PV-25 note, PV-32).
-- The offline check (P9-AC2) needs no table: the trust list is built from the issuers, their types and status lists.
-- Synthetic data only; the application reaches the new tables only through the functions below.

CREATE TABLE wallet.diploma_link (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  diploma_id    uuid NOT NULL REFERENCES wallet.diploma(id),
  person_id     uuid NOT NULL,
  token_digest  bytea NOT NULL UNIQUE CHECK (length(token_digest) = 32),
  claims        text[] NOT NULL CHECK (cardinality(claims) <= 9),
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  stopped_at    timestamptz,
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '90 days'),
  CHECK (stopped_at IS NULL OR stopped_at >= created_at)
);
CREATE INDEX diploma_link_diploma ON wallet.diploma_link (diploma_id);
COMMENT ON TABLE wallet.diploma_link IS 'Phase 9 week 7 (PV-29). A verification link for a diploma: the digest of its token, the claims it shows, until when; never the token.';

CREATE TABLE wallet.diploma_check (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  diploma_id  uuid NOT NULL REFERENCES wallet.diploma(id),
  link_id     uuid REFERENCES wallet.diploma_link(id),
  channel     text NOT NULL CHECK (channel IN ('link', 'wallet')),
  verifier    text CHECK (verifier ~ '^[a-z0-9][a-z0-9.-]{2,100}$'),
  outcome     text NOT NULL CHECK (outcome IN ('valid', 'suspended', 'revoked', 'expired')),
  at          timestamptz NOT NULL DEFAULT now(),
  CHECK ((channel = 'link') = (link_id IS NOT NULL)),
  CHECK ((channel = 'wallet') = (verifier IS NOT NULL))
);
CREATE INDEX diploma_check_diploma ON wallet.diploma_check (diploma_id, at DESC);
COMMENT ON TABLE wallet.diploma_check IS 'Phase 9 week 7 (PV-30). Append-only: each check of a diploma, for its holder. No address or identity of whoever opened a link.';

CREATE TABLE wallet.diploma_copy (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  diploma_id  uuid NOT NULL REFERENCES wallet.diploma(id),
  person_id   uuid NOT NULL,
  holder_jkt  text NOT NULL CHECK (holder_jkt ~ '^[A-Za-z0-9_-]{43}$'),
  issued_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX diploma_copy_diploma ON wallet.diploma_copy (diploma_id);
COMMENT ON TABLE wallet.diploma_copy IS 'Phase 9 week 7. Copies of a diploma bound to the holder''s wallet key (OpenID4VCI); they share the diploma''s status entry.';

ALTER TABLE wallet.diploma_link ENABLE ROW LEVEL SECURITY;
ALTER TABLE wallet.diploma_check ENABLE ROW LEVEL SECURITY;
ALTER TABLE wallet.diploma_copy ENABLE ROW LEVEL SECURITY;

-- 1. A link for the holder's own valid diploma (PV-29: 1, 7, 30 or 90 days; at most 10 open links per diploma; the
-- claims among the diploma's own). Outcomes: created, unknown (not this person's), not-valid (suspended or revoked),
-- too-many, bad-claims.
CREATE FUNCTION wallet.create_diploma_link(p_person uuid, p_diploma uuid, p_token_digest bytea, p_claims text[], p_days integer,
                                           OUT link_id uuid, OUT expires_at timestamptz, OUT outcome text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, wallet AS $$
DECLARE d wallet.diploma%ROWTYPE;
BEGIN
  IF p_days IS NULL OR p_days NOT IN (1, 7, 30, 90) THEN RAISE EXCEPTION 'a link works 1, 7, 30 or 90 days' USING ERRCODE = '22023'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('wallet.diploma_link:' || p_diploma::text, 0));
  SELECT * INTO d FROM wallet.diploma dd WHERE dd.id = p_diploma AND dd.holder_person_id = p_person;
  IF NOT FOUND THEN outcome := 'unknown'; RETURN; END IF;
  IF d.status <> 'valid' OR d.expires_at <= now() THEN outcome := 'not-valid'; RETURN; END IF;
  IF p_claims IS NULL OR cardinality(p_claims) > 9 OR EXISTS (SELECT FROM unnest(p_claims) c WHERE NOT d.claims ? c)
     OR (SELECT count(DISTINCT c) FROM unnest(p_claims) c) <> cardinality(p_claims) THEN
    outcome := 'bad-claims'; RETURN;
  END IF;
  IF (SELECT count(*) FROM wallet.diploma_link l WHERE l.diploma_id = p_diploma AND l.stopped_at IS NULL AND l.expires_at > now()) >= 10 THEN
    outcome := 'too-many'; RETURN;
  END IF;
  INSERT INTO wallet.diploma_link (diploma_id, person_id, token_digest, claims, expires_at)
  VALUES (p_diploma, p_person, p_token_digest, p_claims, now() + make_interval(days => p_days))
  RETURNING id, diploma_link.expires_at INTO link_id, expires_at;
  outcome := 'created';
END $$;

-- The holder's links for one diploma, newest first, with how often each was used.
CREATE FUNCTION wallet.diploma_links(p_person uuid, p_diploma uuid)
  RETURNS TABLE (id uuid, claims text[], created_at timestamptz, expires_at timestamptz, stopped_at timestamptz, checks bigint, last_check timestamptz)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, wallet AS $$
  SELECT l.id, l.claims, l.created_at, l.expires_at, l.stopped_at,
         (SELECT count(*) FROM wallet.diploma_check c WHERE c.link_id = l.id), (SELECT max(c.at) FROM wallet.diploma_check c WHERE c.link_id = l.id)
    FROM wallet.diploma_link l WHERE l.diploma_id = p_diploma AND l.person_id = p_person
   ORDER BY l.created_at DESC LIMIT 100
$$;

-- The holder switches a link off (true when it was open).
CREATE FUNCTION wallet.stop_diploma_link(p_person uuid, p_link uuid) RETURNS boolean
  LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, wallet AS $$
  WITH s AS (UPDATE wallet.diploma_link l SET stopped_at = now()
              WHERE l.id = p_link AND l.person_id = p_person AND l.stopped_at IS NULL AND l.expires_at > now() RETURNING 1)
  SELECT EXISTS (SELECT FROM s)
$$;

-- An open link's diploma: the signed credential and the claims to show. Nothing when the link is unknown, stopped,
-- expired, or the diploma is no longer the holder's (one answer for all, so a link says nothing once it is off).
CREATE FUNCTION wallet.diploma_by_link(p_token_digest bytea)
  RETURNS TABLE (link_id uuid, diploma_id uuid, claims text[], credential text, link_expires_at timestamptz)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, wallet AS $$
  SELECT l.id, d.id, l.claims, d.credential, l.expires_at
    FROM wallet.diploma_link l JOIN wallet.diploma d ON d.id = l.diploma_id
   WHERE l.token_digest = p_token_digest AND l.stopped_at IS NULL AND l.expires_at > now()
     AND d.holder_person_id = l.person_id AND d.credential IS NOT NULL
$$;

-- 2. The holder's log: a check by a link (the core verified the diploma and states the outcome)...
CREATE FUNCTION wallet.record_diploma_link_check(p_link uuid, p_outcome text) RETURNS void
  LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, wallet AS $$
  INSERT INTO wallet.diploma_check (diploma_id, link_id, channel, outcome)
  SELECT l.diploma_id, l.id, 'link', p_outcome FROM wallet.diploma_link l WHERE l.id = p_link
$$;

-- ... and a presentation from the wallet to a registered verifier, found by the status entry the diploma and its copies
-- share (true when it is a collected diploma).
CREATE FUNCTION wallet.record_diploma_presentation(p_status_list bigint, p_status_idx integer, p_verifier text, p_outcome text) RETURNS boolean
  LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, wallet AS $$
  WITH ins AS (
    INSERT INTO wallet.diploma_check (diploma_id, channel, verifier, outcome)
    SELECT d.id, 'wallet', p_verifier, p_outcome FROM wallet.diploma d
     WHERE d.status_list_id = p_status_list AND d.status_idx = p_status_idx AND d.holder_person_id IS NOT NULL
    RETURNING 1)
  SELECT EXISTS (SELECT FROM ins)
$$;

CREATE FUNCTION wallet.diploma_checks(p_person uuid, p_diploma uuid, p_limit integer)
  RETURNS TABLE (at timestamptz, channel text, outcome text, link_id uuid, verifier text, verifier_display jsonb)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, wallet AS $$
  SELECT c.at, c.channel, c.outcome, c.link_id, c.verifier, v.display
    FROM wallet.diploma_check c JOIN wallet.diploma d ON d.id = c.diploma_id
    LEFT JOIN wallet.verifier v ON v.client_id = c.verifier
   WHERE c.diploma_id = p_diploma AND d.holder_person_id = p_person
   ORDER BY c.at DESC, c.id DESC LIMIT least(greatest(p_limit, 1), 200)
$$;

-- 3. An offer of a key-bound copy of the holder's own valid diploma (Phase 4's offer: pre-authorised code, transaction
-- code, at most 5 open offers per person). P0002 not this person's diploma; 55000 not valid; 54000 too many offers.
CREATE FUNCTION wallet.create_diploma_offer(p_person uuid, p_diploma uuid, p_code_digest bytea, p_tx_digest bytea, p_ttl_seconds integer,
                                            OUT offer_id uuid, OUT expires_at timestamptz)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, wallet AS $$
DECLARE d wallet.diploma%ROWTYPE;
BEGIN
  SELECT * INTO d FROM wallet.diploma dd WHERE dd.id = p_diploma AND dd.holder_person_id = p_person;
  IF NOT FOUND THEN RAISE EXCEPTION 'no such diploma of yours' USING ERRCODE = 'P0002'; END IF;
  IF d.status <> 'valid' OR d.expires_at <= now() THEN RAISE EXCEPTION 'the diploma is not valid' USING ERRCODE = '55000'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('wallet.offer:' || p_person::text, 0));
  IF (SELECT count(*) FROM wallet.credential_offer o WHERE o.subject_person_id = p_person AND o.redeemed_at IS NULL AND o.expires_at > now()) >= 5 THEN
    RAISE EXCEPTION 'too many open offers' USING ERRCODE = '54000';
  END IF;
  INSERT INTO wallet.credential_offer (credential_type_id, subject_person_id, code_digest, tx_code_digest, expires_at, subject_ref)
  VALUES (d.credential_type_id, p_person, p_code_digest, p_tx_digest, now() + make_interval(secs => least(greatest(p_ttl_seconds, 60), 1800)), d.id)
  RETURNING id, credential_offer.expires_at INTO offer_id, expires_at;
END $$;

-- The credential step for a diploma copy: the access token is used once; the diploma must still be the offer's
-- person's and valid. Returns what to sign: the diploma's claims, status entry and expiry. 28000 token not usable;
-- 22023 not a diploma offer; 55000 the diploma is no longer valid or no longer this person's.
CREATE FUNCTION wallet.issue_diploma_copy(p_token_digest bytea, p_holder_jkt text,
                                          OUT copy_id uuid, OUT diploma_id uuid, OUT claims jsonb, OUT status_list_id bigint, OUT status_idx integer,
                                          OUT expires_at timestamptz)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, wallet AS $$
DECLARE t wallet.access_token%ROWTYPE; o wallet.credential_offer%ROWTYPE; d wallet.diploma%ROWTYPE;
BEGIN
  SELECT * INTO t FROM wallet.access_token tk WHERE tk.digest = p_token_digest FOR UPDATE;
  IF NOT FOUND OR t.used_at IS NOT NULL OR t.expires_at <= now() THEN RAISE EXCEPTION 'access token not usable' USING ERRCODE = '28000'; END IF;
  SELECT * INTO o FROM wallet.credential_offer co WHERE co.id = t.offer_id;
  IF o.subject_ref IS NULL OR NOT EXISTS (SELECT FROM wallet.credential_type ct WHERE ct.id = o.credential_type_id AND ct.claim_source = 'issuer-batch') THEN
    RAISE EXCEPTION 'not an offer of a diploma copy' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO d FROM wallet.diploma dd WHERE dd.id = o.subject_ref AND dd.holder_person_id = o.subject_person_id FOR SHARE;
  IF NOT FOUND OR d.status <> 'valid' OR d.expires_at <= now() THEN RAISE EXCEPTION 'the diploma is no longer valid' USING ERRCODE = '55000'; END IF;
  UPDATE wallet.access_token tk SET used_at = now() WHERE tk.digest = t.digest;
  INSERT INTO wallet.diploma_copy (diploma_id, person_id, holder_jkt) VALUES (d.id, o.subject_person_id, p_holder_jkt) RETURNING id INTO copy_id;
  diploma_id := d.id;
  claims := d.claims;
  status_list_id := d.status_list_id;
  status_idx := d.status_idx;
  expires_at := d.expires_at;
END $$;

-- The trust list (P9-AC2): the cell's active education issuers that issue diplomas from a batch, with their keys,
-- types and status lists. Public facts only.
CREATE FUNCTION wallet.trust_list()
  RETURNS TABLE (slug text, issuer_url text, display jsonb, simulated boolean, kid text, public_jwk jsonb, vct text[], status_lists bigint[])
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, wallet AS $$
  SELECT i.slug, i.issuer_url, i.display, p.simulated, i.kid, i.public_jwk,
         array_agg(DISTINCT ct.vct ORDER BY ct.vct),
         coalesce((SELECT array_agg(sl.id ORDER BY sl.id) FROM wallet.status_list sl WHERE sl.issuer_id = i.id), '{}')
    FROM wallet.issuer i
    JOIN wallet.issuer_profile p ON p.issuer_id = i.id
    JOIN wallet.credential_type ct ON ct.issuer_id = i.id AND ct.claim_source = 'issuer-batch'
   WHERE i.kind = 'education' AND i.status = 'active'
   GROUP BY i.id, i.slug, i.issuer_url, i.display, p.simulated, i.kid, i.public_jwk
   ORDER BY i.slug
$$;

DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'wallet.create_diploma_link(uuid, uuid, bytea, text[], integer)', 'wallet.diploma_links(uuid, uuid)', 'wallet.stop_diploma_link(uuid, uuid)',
    'wallet.diploma_by_link(bytea)', 'wallet.record_diploma_link_check(uuid, text)', 'wallet.record_diploma_presentation(bigint, integer, text, text)',
    'wallet.diploma_checks(uuid, uuid, integer)', 'wallet.create_diploma_offer(uuid, uuid, bytea, bytea, integer)', 'wallet.issue_diploma_copy(bytea, text)',
    'wallet.trust_list()']
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO civora_core_app', f);
  END LOOP;
END $$;

-- Down Migration
DO $$
BEGIN
  IF EXISTS (SELECT FROM wallet.diploma_link) OR EXISTS (SELECT FROM wallet.diploma_check) OR EXISTS (SELECT FROM wallet.diploma_copy) THEN
    RAISE EXCEPTION 'diploma links, checks or copies exist: going below week 7 would lose them' USING ERRCODE = '55000';
  END IF;
END $$;
DROP FUNCTION wallet.trust_list();
DROP FUNCTION wallet.issue_diploma_copy(bytea, text);
DROP FUNCTION wallet.create_diploma_offer(uuid, uuid, bytea, bytea, integer);
DROP FUNCTION wallet.diploma_checks(uuid, uuid, integer);
DROP FUNCTION wallet.record_diploma_presentation(bigint, integer, text, text);
DROP FUNCTION wallet.record_diploma_link_check(uuid, text);
DROP FUNCTION wallet.diploma_by_link(bytea);
DROP FUNCTION wallet.stop_diploma_link(uuid, uuid);
DROP FUNCTION wallet.diploma_links(uuid, uuid);
DROP FUNCTION wallet.create_diploma_link(uuid, uuid, bytea, text[], integer);
DROP TABLE wallet.diploma_copy;
DROP TABLE wallet.diploma_check;
DROP TABLE wallet.diploma_link;
