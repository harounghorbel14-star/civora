-- Up Migration
-- Phase 7 week 8, P7-F4 (doc phase-7/00 §5, question Q7-7): telemedicine appointment scheduling on the Phase 6
-- appointments engine. An office's calendar says whether its appointments are in person or remote (a teleconsultation),
-- and each appointment keeps the mode it was booked with: a later change of the calendar does not turn a booked visit
-- into a remote one or the reverse (the office cancels or moves it, as for any other change, and the applicant is told).
-- Scheduling only: no video platform, no link to join, no clinical content, no health data. In this prototype how to
-- join comes from the clinic itself, outside CIVORA; choosing a video platform is a later decision (Q7-7).

ALTER TABLE appointments.office_calendar ADD COLUMN mode text NOT NULL DEFAULT 'in-person' CHECK (mode IN ('in-person', 'remote'));
COMMENT ON COLUMN appointments.office_calendar.mode IS 'P7-F4. in-person: at the office; remote: a teleconsultation (scheduling only, no video platform in CIVORA).';
ALTER TABLE appointments.appointment ADD COLUMN mode text NOT NULL DEFAULT 'in-person' CHECK (mode IN ('in-person', 'remote'));
COMMENT ON COLUMN appointments.appointment.mode IS 'P7-F4. The office''s mode when the appointment was booked; kept when the calendar changes.';

-- The mode comes from the office's calendar, never from the caller (book() takes no mode).
CREATE FUNCTION appointments.appointment_mode() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, appointments AS $$
BEGIN
  SELECT c.mode INTO NEW.mode FROM office_calendar c WHERE c.office_id = NEW.office_id;
  IF NEW.mode IS NULL THEN RAISE EXCEPTION 'this office takes no appointments' USING ERRCODE = '42704'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER appointment_mode BEFORE INSERT ON appointments.appointment FOR EACH ROW EXECUTE FUNCTION appointments.appointment_mode();
CREATE FUNCTION appointments.keep_mode() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF NEW.mode IS DISTINCT FROM OLD.mode THEN RAISE EXCEPTION 'an appointment keeps the mode it was booked with' USING ERRCODE = '42501'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER appointment_keep_mode BEFORE UPDATE OF mode ON appointments.appointment FOR EACH ROW EXECUTE FUNCTION appointments.keep_mode();
REVOKE ALL ON FUNCTION appointments.appointment_mode(), appointments.keep_mode() FROM PUBLIC;

DROP FUNCTION appointments.set_calendar(uuid, integer, jsonb, text, jsonb, integer, integer, integer, integer, integer, date[], boolean);
CREATE FUNCTION appointments.set_calendar(p_office uuid, p_expected_version integer, p_name jsonb, p_time_zone text, p_hours jsonb,
    p_slot_minutes integer, p_capacity integer, p_horizon_days integer, p_min_notice_minutes integer, p_max_per_person integer,
    p_closed_dates date[], p_active boolean, p_mode text) RETURNS integer
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, appointments AS $$
DECLARE
  v_person uuid := current_person();
  v_tenant uuid := current_tenant();
  v_cal    office_calendar;
  v_today  date;
BEGIN
  IF v_person IS NULL OR v_tenant IS NULL OR NOT (current_is_tenant_admin() OR p_office = ANY (current_supervised())) THEN
    RAISE EXCEPTION 'the institution''s administrator or the office''s supervisor sets its calendar' USING ERRCODE = '42501';
  END IF;
  IF p_time_zone IS NULL OR NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = p_time_zone) THEN
    RAISE EXCEPTION 'unknown time zone' USING ERRCODE = '22023';
  END IF;
  IF p_mode IS NULL OR p_mode NOT IN ('in-person', 'remote') THEN
    RAISE EXCEPTION 'mode: in-person or remote' USING ERRCODE = '22023';
  END IF;
  PERFORM check_hours(p_hours, p_slot_minutes);
  SELECT * INTO v_cal FROM office_calendar c WHERE c.office_id = p_office FOR UPDATE;
  IF FOUND AND v_cal.tenant_id <> v_tenant THEN
    RAISE EXCEPTION 'office not found' USING ERRCODE = '42704';
  END IF;
  IF (FOUND AND p_expected_version IS NOT NULL AND p_expected_version <> v_cal.version) OR (NOT FOUND AND coalesce(p_expected_version, 0) <> 0) THEN
    RAISE EXCEPTION 'the calendar has changed: version %', coalesce(v_cal.version, 0) USING ERRCODE = '55000';
  END IF;
  INSERT INTO office_calendar AS c (office_id, tenant_id, name, time_zone, hours, slot_minutes, capacity, horizon_days, min_notice_minutes,
                                    max_per_person, closed_dates, active, mode, changed_by, changed_at)
  VALUES (p_office, v_tenant, p_name, p_time_zone, p_hours, p_slot_minutes, p_capacity, p_horizon_days, p_min_notice_minutes,
          p_max_per_person, coalesce(p_closed_dates, '{}'), coalesce(p_active, true), p_mode, v_person, now())
  ON CONFLICT (office_id) DO UPDATE SET name = EXCLUDED.name, time_zone = EXCLUDED.time_zone, hours = EXCLUDED.hours,
    slot_minutes = EXCLUDED.slot_minutes, capacity = EXCLUDED.capacity, horizon_days = EXCLUDED.horizon_days,
    min_notice_minutes = EXCLUDED.min_notice_minutes, max_per_person = EXCLUDED.max_per_person, closed_dates = EXCLUDED.closed_dates,
    active = EXCLUDED.active, mode = EXCLUDED.mode, version = c.version + 1, generated_until = NULL, changed_by = EXCLUDED.changed_by, changed_at = EXCLUDED.changed_at
  RETURNING * INTO v_cal;
  UPDATE slot s SET closed = true WHERE s.office_id = p_office AND s.starts_at > now() AND NOT s.closed;
  IF v_cal.active THEN
    v_today := (now() AT TIME ZONE v_cal.time_zone)::date;
    PERFORM generate_slots(v_cal, v_today, v_today + v_cal.horizon_days, true);
    UPDATE office_calendar c SET generated_until = v_today + v_cal.horizon_days WHERE c.office_id = p_office;
  END IF;
  RETURN v_cal.version;
END $$;

REVOKE ALL ON FUNCTION appointments.set_calendar(uuid, integer, jsonb, text, jsonb, integer, integer, integer, integer, integer, date[], boolean, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION appointments.set_calendar(uuid, integer, jsonb, text, jsonb, integer, integer, integer, integer, integer, date[], boolean, text) TO civora_core_app;

-- The office's messages say "remote" for a remote appointment and do not send the applicant to the office (P6-DB9
-- templates are append-only: new keys, the in-person ones unchanged). The outbox claim adds the appointment's mode.
CREATE OR REPLACE FUNCTION appointments.claim_outbox(p_limit integer, p_lease_seconds integer)
  RETURNS TABLE (id bigint, event_type text, aggregate_id uuid, seq integer, payload jsonb, created_at timestamptz)
  LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, appointments AS $$
  WITH c AS (
    SELECT o.id FROM outbox o
     WHERE o.published_at IS NULL AND (o.claimed_until IS NULL OR o.claimed_until < now())
     ORDER BY o.id LIMIT least(greatest(p_limit, 1), 1000) FOR UPDATE SKIP LOCKED),
  u AS (
    UPDATE outbox o SET claimed_until = now() + make_interval(secs => least(greatest(p_lease_seconds, 5), 3600)), attempts = o.attempts + 1
      FROM c WHERE o.id = c.id
    RETURNING o.id, o.event_type, o.appointment_id, o.seq, o.payload, o.created_at)
  SELECT u.id, u.event_type, u.appointment_id, u.seq,
         u.payload || jsonb_build_object('reference', a.reference, 'office', cal.name, 'timeZone', cal.time_zone, 'mode', a.mode,
           'actorKind', (SELECT e.actor_kind FROM appointment_event e WHERE e.appointment_id = u.appointment_id AND e.seq = u.seq)),
         u.created_at
    FROM u JOIN appointment a ON a.id = u.appointment_id JOIN office_calendar cal ON cal.office_id = a.office_id
   ORDER BY u.id
$$;

INSERT INTO notifications.template (key, channel, locale, version, subject, body) VALUES
('appointment.booked-remote', 'in-app', 'ar', 1, 'تمّ حجز موعدك عن بُعد', 'موعدك عن بُعد رقم {reference} مع {office} يوم {date} على الساعة {time}. سيُعلمك المكتب بطريقة الالتحاق به، ولا داعي للتنقّل. يمكنك تغييره أو إلغاؤه قبل موعده.'),
('appointment.booked-remote', 'in-app', 'fr', 1, 'Votre rendez-vous à distance est réservé', 'Votre rendez-vous à distance {reference} avec {office} est le {date} à {time}. Le bureau vous indiquera comment le rejoindre ; inutile de vous déplacer. Vous pouvez le déplacer ou l’annuler avant l’heure.'),
('appointment.booked-remote', 'in-app', 'en', 1, 'Your remote appointment is booked', 'Your remote appointment {reference} with {office} is on {date} at {time}. The office will tell you how to join; you do not need to go there. You can move or cancel it before then.'),
('appointment.booked-remote', 'email', 'ar', 1, 'تمّ حجز موعدك عن بُعد {reference}', 'موعدك عن بُعد رقم {reference} مع {office} يوم {date} على الساعة {time}. سيُعلمك المكتب بطريقة الالتحاق به، ولا داعي للتنقّل. يمكنك تغييره أو إلغاؤه من فضائك على CIVORA قبل موعده.'),
('appointment.booked-remote', 'email', 'fr', 1, 'Votre rendez-vous à distance {reference} est réservé', 'Votre rendez-vous à distance {reference} avec {office} est le {date} à {time}. Le bureau vous indiquera comment le rejoindre ; inutile de vous déplacer. Vous pouvez le déplacer ou l’annuler depuis votre espace CIVORA avant l’heure.'),
('appointment.booked-remote', 'email', 'en', 1, 'Your remote appointment {reference} is booked', 'Your remote appointment {reference} with {office} is on {date} at {time}. The office will tell you how to join; you do not need to go there. You can move or cancel it from your CIVORA space before then.'),
('appointment.rescheduled-remote', 'in-app', 'ar', 1, 'تغيّر موعدك عن بُعد', 'أصبح موعدك عن بُعد رقم {reference} مع {office} يوم {date} على الساعة {time}.'),
('appointment.rescheduled-remote', 'in-app', 'fr', 1, 'Votre rendez-vous à distance a changé', 'Votre rendez-vous à distance {reference} avec {office} est désormais le {date} à {time}.'),
('appointment.rescheduled-remote', 'in-app', 'en', 1, 'Your remote appointment has changed', 'Your remote appointment {reference} with {office} is now on {date} at {time}.'),
('appointment.rescheduled-remote', 'email', 'ar', 1, 'تغيّر موعدك عن بُعد {reference}', 'أصبح موعدك عن بُعد رقم {reference} مع {office} يوم {date} على الساعة {time}.'),
('appointment.rescheduled-remote', 'email', 'fr', 1, 'Votre rendez-vous à distance {reference} a changé', 'Votre rendez-vous à distance {reference} avec {office} est désormais le {date} à {time}.'),
('appointment.rescheduled-remote', 'email', 'en', 1, 'Your remote appointment {reference} has changed', 'Your remote appointment {reference} with {office} is now on {date} at {time}.'),
('appointment.rescheduled-remote', 'sms', 'ar', 1, NULL, 'CIVORA: أصبح موعدك عن بُعد {reference} يوم {date} على الساعة {time}.'),
('appointment.rescheduled-remote', 'sms', 'fr', 1, NULL, 'CIVORA : votre rendez-vous à distance {reference} est désormais le {date} à {time}.'),
('appointment.rescheduled-remote', 'sms', 'en', 1, NULL, 'CIVORA: your remote appointment {reference} is now on {date} at {time}.'),
('appointment.cancelled-remote', 'in-app', 'ar', 1, 'أُلغي موعدك عن بُعد', 'أُلغي موعدك عن بُعد رقم {reference} مع {office} الذي كان يوم {date} على الساعة {time}. يمكنك حجز موعد آخر.'),
('appointment.cancelled-remote', 'in-app', 'fr', 1, 'Votre rendez-vous à distance est annulé', 'Votre rendez-vous à distance {reference} avec {office}, prévu le {date} à {time}, est annulé. Vous pouvez en réserver un autre.'),
('appointment.cancelled-remote', 'in-app', 'en', 1, 'Your remote appointment is cancelled', 'Your remote appointment {reference} with {office}, on {date} at {time}, is cancelled. You can book another.'),
('appointment.cancelled-remote', 'email', 'ar', 1, 'أُلغي موعدك عن بُعد {reference}', 'أُلغي موعدك عن بُعد رقم {reference} مع {office} الذي كان يوم {date} على الساعة {time}. يمكنك حجز موعد آخر من فضائك على CIVORA.'),
('appointment.cancelled-remote', 'email', 'fr', 1, 'Votre rendez-vous à distance {reference} est annulé', 'Votre rendez-vous à distance {reference} avec {office}, prévu le {date} à {time}, est annulé. Vous pouvez en réserver un autre depuis votre espace CIVORA.'),
('appointment.cancelled-remote', 'email', 'en', 1, 'Your remote appointment {reference} is cancelled', 'Your remote appointment {reference} with {office}, on {date} at {time}, is cancelled. You can book another from your CIVORA space.'),
('appointment.cancelled-remote', 'sms', 'ar', 1, NULL, 'CIVORA: أُلغي موعدك عن بُعد {reference} يوم {date}. يمكنك حجز موعد آخر.'),
('appointment.cancelled-remote', 'sms', 'fr', 1, NULL, 'CIVORA : votre rendez-vous à distance {reference} du {date} est annulé. Vous pouvez en réserver un autre.'),
('appointment.cancelled-remote', 'sms', 'en', 1, NULL, 'CIVORA: your remote appointment {reference} on {date} is cancelled. You can book another.');

-- Down Migration
CREATE OR REPLACE FUNCTION appointments.claim_outbox(p_limit integer, p_lease_seconds integer)
  RETURNS TABLE (id bigint, event_type text, aggregate_id uuid, seq integer, payload jsonb, created_at timestamptz)
  LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, appointments AS $$
  WITH c AS (
    SELECT o.id FROM outbox o
     WHERE o.published_at IS NULL AND (o.claimed_until IS NULL OR o.claimed_until < now())
     ORDER BY o.id LIMIT least(greatest(p_limit, 1), 1000) FOR UPDATE SKIP LOCKED),
  u AS (
    UPDATE outbox o SET claimed_until = now() + make_interval(secs => least(greatest(p_lease_seconds, 5), 3600)), attempts = o.attempts + 1
      FROM c WHERE o.id = c.id
    RETURNING o.id, o.event_type, o.appointment_id, o.seq, o.payload, o.created_at)
  SELECT u.id, u.event_type, u.appointment_id, u.seq,
         u.payload || jsonb_build_object('reference', a.reference, 'office', cal.name, 'timeZone', cal.time_zone,
           'actorKind', (SELECT e.actor_kind FROM appointment_event e WHERE e.appointment_id = u.appointment_id AND e.seq = u.seq)),
         u.created_at
    FROM u JOIN appointment a ON a.id = u.appointment_id JOIN office_calendar cal ON cal.office_id = a.office_id
   ORDER BY u.id
$$;

-- Templates are append-only (even for the owner): the remote keys stay, unused, below this migration.
DROP FUNCTION appointments.set_calendar(uuid, integer, jsonb, text, jsonb, integer, integer, integer, integer, integer, date[], boolean, text);
CREATE FUNCTION appointments.set_calendar(p_office uuid, p_expected_version integer, p_name jsonb, p_time_zone text, p_hours jsonb,
    p_slot_minutes integer, p_capacity integer, p_horizon_days integer, p_min_notice_minutes integer, p_max_per_person integer,
    p_closed_dates date[], p_active boolean) RETURNS integer
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, appointments AS $$
DECLARE
  v_person uuid := current_person();
  v_tenant uuid := current_tenant();
  v_cal    office_calendar;
  v_today  date;
BEGIN
  IF v_person IS NULL OR v_tenant IS NULL OR NOT (current_is_tenant_admin() OR p_office = ANY (current_supervised())) THEN
    RAISE EXCEPTION 'the institution''s administrator or the office''s supervisor sets its calendar' USING ERRCODE = '42501';
  END IF;
  IF p_time_zone IS NULL OR NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = p_time_zone) THEN
    RAISE EXCEPTION 'unknown time zone' USING ERRCODE = '22023';
  END IF;
  PERFORM check_hours(p_hours, p_slot_minutes);
  SELECT * INTO v_cal FROM office_calendar c WHERE c.office_id = p_office FOR UPDATE;
  IF FOUND AND v_cal.tenant_id <> v_tenant THEN
    RAISE EXCEPTION 'office not found' USING ERRCODE = '42704';
  END IF;
  IF (FOUND AND p_expected_version IS NOT NULL AND p_expected_version <> v_cal.version) OR (NOT FOUND AND coalesce(p_expected_version, 0) <> 0) THEN
    RAISE EXCEPTION 'the calendar has changed: version %', coalesce(v_cal.version, 0) USING ERRCODE = '55000';
  END IF;
  INSERT INTO office_calendar AS c (office_id, tenant_id, name, time_zone, hours, slot_minutes, capacity, horizon_days, min_notice_minutes,
                                    max_per_person, closed_dates, active, changed_by, changed_at)
  VALUES (p_office, v_tenant, p_name, p_time_zone, p_hours, p_slot_minutes, p_capacity, p_horizon_days, p_min_notice_minutes,
          p_max_per_person, coalesce(p_closed_dates, '{}'), coalesce(p_active, true), v_person, now())
  ON CONFLICT (office_id) DO UPDATE SET name = EXCLUDED.name, time_zone = EXCLUDED.time_zone, hours = EXCLUDED.hours,
    slot_minutes = EXCLUDED.slot_minutes, capacity = EXCLUDED.capacity, horizon_days = EXCLUDED.horizon_days,
    min_notice_minutes = EXCLUDED.min_notice_minutes, max_per_person = EXCLUDED.max_per_person, closed_dates = EXCLUDED.closed_dates,
    active = EXCLUDED.active, version = c.version + 1, generated_until = NULL, changed_by = EXCLUDED.changed_by, changed_at = EXCLUDED.changed_at
  RETURNING * INTO v_cal;
  UPDATE slot s SET closed = true WHERE s.office_id = p_office AND s.starts_at > now() AND NOT s.closed;
  IF v_cal.active THEN
    v_today := (now() AT TIME ZONE v_cal.time_zone)::date;
    PERFORM generate_slots(v_cal, v_today, v_today + v_cal.horizon_days, true);
    UPDATE office_calendar c SET generated_until = v_today + v_cal.horizon_days WHERE c.office_id = p_office;
  END IF;
  RETURN v_cal.version;
END $$;

REVOKE ALL ON FUNCTION appointments.set_calendar(uuid, integer, jsonb, text, jsonb, integer, integer, integer, integer, integer, date[], boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION appointments.set_calendar(uuid, integer, jsonb, text, jsonb, integer, integer, integer, integer, integer, date[], boolean) TO civora_core_app;
DROP TRIGGER appointment_keep_mode ON appointments.appointment;
DROP TRIGGER appointment_mode ON appointments.appointment;
DROP FUNCTION appointments.keep_mode();
DROP FUNCTION appointments.appointment_mode();
ALTER TABLE appointments.appointment DROP COLUMN mode;
ALTER TABLE appointments.office_calendar DROP COLUMN mode;
