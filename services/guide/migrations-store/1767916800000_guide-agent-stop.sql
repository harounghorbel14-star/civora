-- Up Migration
-- Phase 10, work package 9, part b (doc phase-10/11): the cell operator's stop of an agent, without a restart (the
-- ADR-026 kill switch, per tenant and per agent; doc phase-10/04 §4). A stop holds for one tenant, or for every tenant of
-- the cell ('*'). It only turns an agent off: it never turns on an agent that the country pack or the operator's
-- overrides file has off, and resuming returns to what they say. Every replica reads agent_stop.
--   * agent_stop: one row per stop in force; resuming deletes it;
--   * agent_stop_event: what was done, by whom, when and why. guide-ai's account may add and read events, and delete
--     only those that have expired (the purge, under a row policy): no update. Kept a year (PROPOSED P10-PV15). The
--     reason is redacted like a staff note (P10-SEC2).

CREATE TABLE guide_store.agent_stop (
  agent       text NOT NULL CHECK (agent IN ('guide', 'workspace-assistant')),
  tenant      text NOT NULL CHECK (tenant = '*' OR tenant ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  stopped_at  timestamptz NOT NULL,
  stopped_by  text NOT NULL CHECK (length(stopped_by) BETWEEN 1 AND 255),
  reason      text NOT NULL CHECK (length(reason) BETWEEN 3 AND 300),
  PRIMARY KEY (agent, tenant)
);

CREATE TABLE guide_store.agent_stop_event (
  id          uuid PRIMARY KEY,
  agent       text NOT NULL CHECK (agent IN ('guide', 'workspace-assistant')),
  tenant      text NOT NULL CHECK (tenant = '*' OR tenant ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  action      text NOT NULL CHECK (action IN ('stop', 'resume')),
  at          timestamptz NOT NULL,
  actor       text NOT NULL CHECK (length(actor) BETWEEN 1 AND 255),
  reason      text NOT NULL CHECK (length(reason) BETWEEN 3 AND 300),
  expires_at  timestamptz NOT NULL CHECK (expires_at > at)
);
CREATE INDEX ON guide_store.agent_stop_event (at DESC, id);
CREATE INDEX ON guide_store.agent_stop_event (expires_at);

GRANT SELECT, INSERT, DELETE ON guide_store.agent_stop TO civora_guide_store_app;
GRANT SELECT, INSERT, DELETE ON guide_store.agent_stop_event TO civora_guide_store_app;
-- The history is kept: the account deletes an event only once it has expired.
ALTER TABLE guide_store.agent_stop_event ENABLE ROW LEVEL SECURITY;
CREATE POLICY agent_stop_event_read ON guide_store.agent_stop_event FOR SELECT TO civora_guide_store_app USING (true);
CREATE POLICY agent_stop_event_add ON guide_store.agent_stop_event FOR INSERT TO civora_guide_store_app WITH CHECK (true);
CREATE POLICY agent_stop_event_purge ON guide_store.agent_stop_event FOR DELETE TO civora_guide_store_app USING (expires_at <= now());

-- Down Migration
DROP TABLE guide_store.agent_stop_event;
DROP TABLE guide_store.agent_stop;
