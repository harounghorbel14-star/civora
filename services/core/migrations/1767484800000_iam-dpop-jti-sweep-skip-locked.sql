-- Up Migration
-- Fix to the DPoP replay store (1764547200000_iam-dpop-jti.sql; ASVS 5.0 V10.3.5; doc phase-3/14): a claim no longer
-- waits for expired rows that another claim is sweeping.
--
-- Each claim deleted up to 200 expired identifiers and waited for any of them that another claim had locked. Claims
-- that saw different sets of expired rows (each transaction has its own now(), and rows expire all the time) could lock
-- them in different orders and deadlock. PostgreSQL then ended one of them after its deadlock timeout (1 s by default),
-- and the core answered the request 503 "Token verification unavailable". This was seen in the Workspace journey on CI,
-- where the web app sends several requests at once, each with its own proof. It was reproduced with 16 concurrent
-- clients and one-second lifetimes: 27 deadlocks (40P01) in 51,307 claims before this change, none in 221,582 after.
--
-- Rows another claim holds are now skipped (FOR UPDATE SKIP LOCKED), and a later claim sweeps them. The replay check
-- itself is unchanged: the INSERT ... ON CONFLICT, and false for an identifier seen inside its window.
-- Test: src/modules/identity-access/dpop-jti.db.test.ts.

CREATE OR REPLACE FUNCTION iam.claim_dpop_jti(p_digest bytea, p_ttl_seconds integer) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, iam AS $$
BEGIN
  IF p_ttl_seconds NOT BETWEEN 1 AND 600 THEN RAISE EXCEPTION 'lifetime must be 1..600 s' USING ERRCODE = '22023'; END IF;
  -- Never waits: rows another claim is sweeping are left to it (or to a later claim).
  DELETE FROM iam.dpop_jti WHERE ctid IN (SELECT ctid FROM iam.dpop_jti WHERE expires_at < now() LIMIT 200 FOR UPDATE SKIP LOCKED);
  -- Fresh when new, or when the earlier use has expired but was not swept yet; a replay inside the window: false.
  INSERT INTO iam.dpop_jti AS d (digest, expires_at) VALUES (p_digest, now() + make_interval(secs => p_ttl_seconds))
    ON CONFLICT (digest) DO UPDATE SET expires_at = EXCLUDED.expires_at WHERE d.expires_at < now();
  RETURN FOUND;
END $$;

-- Down Migration
CREATE OR REPLACE FUNCTION iam.claim_dpop_jti(p_digest bytea, p_ttl_seconds integer) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, iam AS $$
BEGIN
  IF p_ttl_seconds NOT BETWEEN 1 AND 600 THEN RAISE EXCEPTION 'lifetime must be 1..600 s' USING ERRCODE = '22023'; END IF;
  DELETE FROM iam.dpop_jti WHERE ctid IN (SELECT ctid FROM iam.dpop_jti WHERE expires_at < now() LIMIT 200);
  -- Fresh when new, or when the earlier use has expired but was not swept yet; a replay inside the window: false.
  INSERT INTO iam.dpop_jti AS d (digest, expires_at) VALUES (p_digest, now() + make_interval(secs => p_ttl_seconds))
    ON CONFLICT (digest) DO UPDATE SET expires_at = EXCLUDED.expires_at WHERE d.expires_at < now();
  RETURN FOUND;
END $$;
