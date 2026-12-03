-- Up Migration
-- Phase 5 (P5-SEC1, P5-D2; doc phase-5/07 §7): every editorial change is attributable. The workflow decisions were
-- already logged (editorial_review: submitted, approved, changes requested, published) and a report's decision names
-- who took it; registering a source or an office named nobody, and a draft saved again kept only its last editor.
-- One append-only log now records them, written by the database itself (functions and triggers), so no code path of
-- the application can skip it; the application role can neither change nor delete it.

CREATE TABLE catalogue.editorial_event (
  id      bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at      timestamptz NOT NULL DEFAULT clock_timestamp(),
  actor   uuid NOT NULL,
  action  text NOT NULL CHECK (action IN ('source-registered', 'office-registered', 'service-created', 'draft-saved', 'error-report-decided')),
  target  text NOT NULL CHECK (length(target) BETWEEN 1 AND 200),
  detail  jsonb
);
COMMENT ON TABLE catalogue.editorial_event IS 'Append-only log of editorial changes (who, what, when), with editorial_review for the workflow decisions. No personal data beyond the staff member''s person id.';
REVOKE ALL ON catalogue.editorial_event FROM PUBLIC;

-- Registering a source or an office now takes the editor; the versions without it are no longer callable by the application.
CREATE FUNCTION catalogue.add_source(p_kind text, p_title text, p_publisher text, p_url text, p_jort text, p_language text, p_accessed date, p_actor uuid) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, catalogue AS $$
DECLARE r uuid;
BEGIN
  IF p_actor IS NULL THEN RAISE EXCEPTION 'the editor is required' USING ERRCODE = '22023'; END IF;
  r := catalogue.add_source(p_kind, p_title, p_publisher, p_url, p_jort, p_language, p_accessed);
  INSERT INTO catalogue.editorial_event (actor, action, target, detail) VALUES (p_actor, 'source-registered', r::text, jsonb_build_object('url', p_url, 'accessed_on', p_accessed));
  RETURN r;
END $$;

CREATE FUNCTION catalogue.add_office(p_code text, p_name jsonb, p_institution jsonb, p_governorate text, p_address jsonb,
                                     p_lat numeric, p_lon numeric, p_hours jsonb, p_source uuid, p_verified date, p_actor uuid) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, catalogue AS $$
DECLARE r uuid;
BEGIN
  IF p_actor IS NULL THEN RAISE EXCEPTION 'the editor is required' USING ERRCODE = '22023'; END IF;
  r := catalogue.add_office(p_code, p_name, p_institution, p_governorate, p_address, p_lat, p_lon, p_hours, p_source, p_verified);
  INSERT INTO catalogue.editorial_event (actor, action, target, detail) VALUES (p_actor, 'office-registered', r::text, jsonb_build_object('code', p_code, 'source', p_source));
  RETURN r;
END $$;

-- A service created, and every save of a draft (its content as signed later is the version's; the log keeps who
-- saved it and when, not the content).
CREATE FUNCTION catalogue.log_service_created() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, catalogue AS $$
BEGIN
  INSERT INTO catalogue.editorial_event (actor, action, target, detail) VALUES (NEW.created_by, 'service-created', NEW.id::text, jsonb_build_object('code', NEW.code));
  RETURN NEW;
END $$;
CREATE TRIGGER service_created AFTER INSERT ON catalogue.service FOR EACH ROW EXECUTE FUNCTION catalogue.log_service_created();

CREATE FUNCTION catalogue.log_draft_saved() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, catalogue AS $$
BEGIN
  IF NEW.state = 'draft' AND (TG_OP = 'INSERT' OR ROW(NEW.title, NEW.summary, NEW.institution, NEW.online_url, NEW.processing_time, NEW.change_note,
      NEW.last_verified_on, NEW.author) IS DISTINCT FROM ROW(OLD.title, OLD.summary, OLD.institution, OLD.online_url, OLD.processing_time,
      OLD.change_note, OLD.last_verified_on, OLD.author)) THEN
    INSERT INTO catalogue.editorial_event (actor, action, target, detail)
    VALUES (NEW.author, 'draft-saved', NEW.service_id::text || '/' || NEW.version, jsonb_build_object('version', NEW.version));
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER draft_saved AFTER INSERT OR UPDATE ON catalogue.service_version FOR EACH ROW EXECUTE FUNCTION catalogue.log_draft_saved();

CREATE FUNCTION catalogue.log_error_report_decided() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, catalogue AS $$
BEGIN
  IF OLD.status = 'open' AND NEW.status <> 'open' AND NEW.handled_by IS NOT NULL THEN
    INSERT INTO catalogue.editorial_event (actor, action, target, detail) VALUES (NEW.handled_by, 'error-report-decided', NEW.id::text, jsonb_build_object('decision', NEW.status));
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER error_report_decided AFTER UPDATE ON catalogue.content_error_report FOR EACH ROW EXECUTE FUNCTION catalogue.log_error_report_decided();

-- The whole record for the editors and the operator's auditors: these events and the workflow decisions, newest first.
CREATE FUNCTION catalogue.editorial_audit(p_limit integer)
  RETURNS TABLE (at timestamptz, actor uuid, action text, target text, detail jsonb)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, catalogue AS $$
  SELECT * FROM (
    SELECT e.at, e.actor, e.action, e.target, e.detail FROM catalogue.editorial_event e
    UNION ALL
    SELECT r.at, r.reviewer, 'version-' || r.decision, r.service_id::text || '/' || r.version, CASE WHEN r.comment IS NULL THEN NULL ELSE jsonb_build_object('comment', r.comment) END
      FROM catalogue.editorial_review r
  ) x ORDER BY x.at DESC
  LIMIT least(greatest(coalesce(p_limit, 200), 1), 1000)
$$;

REVOKE ALL ON FUNCTION catalogue.add_source(text, text, text, text, text, text, date), catalogue.add_office(text, jsonb, jsonb, text, jsonb, numeric, numeric, jsonb, uuid, date)
  FROM civora_core_app;
REVOKE ALL ON FUNCTION catalogue.add_source(text, text, text, text, text, text, date, uuid), catalogue.add_office(text, jsonb, jsonb, text, jsonb, numeric, numeric, jsonb, uuid, date, uuid),
  catalogue.editorial_audit(integer), catalogue.log_service_created(), catalogue.log_draft_saved(), catalogue.log_error_report_decided() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalogue.add_source(text, text, text, text, text, text, date, uuid),
  catalogue.add_office(text, jsonb, jsonb, text, jsonb, numeric, numeric, jsonb, uuid, date, uuid), catalogue.editorial_audit(integer) TO civora_core_app;

-- Down Migration
GRANT EXECUTE ON FUNCTION catalogue.add_source(text, text, text, text, text, text, date), catalogue.add_office(text, jsonb, jsonb, text, jsonb, numeric, numeric, jsonb, uuid, date) TO civora_core_app;
DROP FUNCTION catalogue.editorial_audit(integer);
DROP TRIGGER error_report_decided ON catalogue.content_error_report;
DROP FUNCTION catalogue.log_error_report_decided();
DROP TRIGGER draft_saved ON catalogue.service_version;
DROP FUNCTION catalogue.log_draft_saved();
DROP TRIGGER service_created ON catalogue.service;
DROP FUNCTION catalogue.log_service_created();
DROP FUNCTION catalogue.add_office(text, jsonb, jsonb, text, jsonb, numeric, numeric, jsonb, uuid, date, uuid);
DROP FUNCTION catalogue.add_source(text, text, text, text, text, text, date, uuid);
DROP TABLE catalogue.editorial_event;
