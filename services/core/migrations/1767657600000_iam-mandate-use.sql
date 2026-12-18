-- Up Migration
-- Phase 9, week 1 (P9-F3; docs/phase-9/02 §4): mandate-aware views. When an agent reads or acts on a principal's
-- records in another module under a mandate, the use is recorded in the mandate's log, which the principal and the
-- agent both see (P3-AC3). The API decides first with Cedar (ADR-006, P3-T4); this function checks again what the
-- database can check (the caller is the agent of an active, unexpired mandate whose scopes cover the action) and
-- records the use. Reads under the same mandate by the same agent are recorded once per ten minutes (PROPOSED), so
-- the principal's log stays readable; every other action is recorded each time.

ALTER TABLE iam.mandate_event DROP CONSTRAINT mandate_event_action_check;
ALTER TABLE iam.mandate_event ADD CONSTRAINT mandate_event_action_check CHECK (
  action IN ('created', 'accepted', 'revoked', 'renounced', 'acted')
  OR action ~ '^(cases|documents|appointments|payments|benefits):(read|submit|manage)$');

CREATE FUNCTION iam.record_mandate_use(p_id uuid, p_action text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, iam AS $$
DECLARE
  v_me uuid := iam.current_person();
  v_m iam.mandate;
  v_domain text := split_part(p_action, ':', 1);
  v_rank int := array_position(ARRAY['read', 'submit', 'manage'], split_part(p_action, ':', 2));
BEGIN
  IF v_me IS NULL THEN RAISE EXCEPTION 'no authenticated person' USING ERRCODE = '42501'; END IF;
  IF p_action !~ '^(cases|documents|appointments|payments|benefits):(read|submit|manage)$' THEN
    RAISE EXCEPTION 'unknown mandate action' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_m FROM iam.mandate m
   WHERE m.id = p_id AND m.agent_id = v_me AND m.status = 'active' AND m.valid_from <= now() AND m.expires_at > now()
   FOR SHARE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  -- A scope covers an action of its domain at its level or below (read < submit < manage), as in the Cedar policies.
  IF NOT EXISTS (SELECT 1 FROM unnest(v_m.scopes) s
                  WHERE split_part(s, ':', 1) = v_domain
                    AND array_position(ARRAY['read', 'submit', 'manage'], split_part(s, ':', 2)) >= v_rank) THEN
    RETURN NULL;
  END IF;
  IF v_rank > 1 OR NOT EXISTS (SELECT 1 FROM iam.mandate_event e
                                WHERE e.mandate_id = p_id AND e.actor_id = v_me AND e.action = p_action
                                  AND e.at > clock_timestamp() - interval '10 minutes') THEN
    INSERT INTO iam.mandate_event (mandate_id, actor_id, action) VALUES (p_id, v_me, p_action);
  END IF;
  RETURN v_m.principal_id;
END $$;

REVOKE ALL ON FUNCTION iam.record_mandate_use(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION iam.record_mandate_use(uuid, text) TO civora_core_app;

-- Down Migration
DROP FUNCTION iam.record_mandate_use(uuid, text);
DELETE FROM iam.mandate_event WHERE action ~ ':';
ALTER TABLE iam.mandate_event DROP CONSTRAINT mandate_event_action_check;
ALTER TABLE iam.mandate_event ADD CONSTRAINT mandate_event_action_check CHECK (action IN ('created', 'accepted', 'revoked', 'renounced', 'acted'));
