-- Up Migration
-- Phase 6, week 5 (P6-D4, P6-F7, P6-DB5..DB7, P6-API3): appointments with capacity, in their own schema (ADR-001).
-- Offices are organisation units by uuid; a case is referenced by uuid and never joined.
--   - An office's calendar: opening hours by day of the week, slot length, places per slot, how far ahead people can
--     book, the notice needed, and how many appointments one person may hold at the office.
--   - Slots are made from the calendar, day by day, up to the horizon. Each has a capacity and a count of bookings.
--   - Booking takes a place with one conditional UPDATE of the slot's row (booked < capacity). Concurrent bookings of
--     the last place queue on the row lock, and only one succeeds. A CHECK backs this up.
--   - Rescheduling locks both slots in a fixed order (so two people swapping times cannot deadlock), takes the new
--     place and frees the old one. Cancelling frees the place.
--   - Every change is in an append-only history and writes an outbox entry (ADR-008), in the same transaction.
-- Locks are always taken in the same order: the calendar (shared; exclusive when it changes), the person at the office
-- (an advisory lock), the appointment, then the slots by id.
-- Writes go only through the SECURITY DEFINER functions below, with the caller in transaction-local settings.

CREATE SCHEMA appointments;

CREATE FUNCTION appointments.current_person() RETURNS uuid LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT nullif(current_setting('app.person_id', true), '')::uuid $$;
CREATE FUNCTION appointments.current_tenant() RETURNS uuid LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT nullif(current_setting('app.tenant_id', true), '')::uuid $$;
CREATE FUNCTION appointments.current_is_tenant_admin() RETURNS boolean LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT coalesce(current_setting('app.tenant_admin', true), '') = 'true' AND appointments.current_tenant() IS NOT NULL $$;
-- The organisation units the staff member works in and those they supervise (read from iam by the API at each request).
CREATE FUNCTION appointments.current_units() RETURNS uuid[] LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT coalesce(string_to_array(nullif(current_setting('app.appt_units', true), ''), ',')::uuid[], '{}'::uuid[]) $$;
CREATE FUNCTION appointments.current_supervised() RETURNS uuid[] LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT coalesce(string_to_array(nullif(current_setting('app.appt_supervised', true), ''), ',')::uuid[], '{}'::uuid[]) $$;
-- Staff of this office of this institution (a member or a supervisor).
CREATE FUNCTION appointments.staff_of(p_tenant uuid, p_office uuid) RETURNS boolean LANGUAGE sql STABLE PARALLEL SAFE
  SET search_path = pg_catalog, appointments
  AS $$ SELECT coalesce(current_tenant() = p_tenant AND (p_office = ANY (current_units()) OR p_office = ANY (current_supervised())), false) $$;
CREATE FUNCTION appointments.utc_text(p timestamptz) RETURNS text LANGUAGE sql IMMUTABLE SET search_path = pg_catalog
  AS $$ SELECT to_char(p AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') $$;
-- "HH:MM" to minutes after midnight.
CREATE FUNCTION appointments.minutes(p text) RETURNS integer LANGUAGE sql IMMUTABLE SET search_path = pg_catalog
  AS $$ SELECT split_part(p, ':', 1)::integer * 60 + split_part(p, ':', 2)::integer $$;

-- P6-DB5. Public: opening hours and rules, no personal data.
CREATE TABLE appointments.office_calendar (
  office_id          uuid PRIMARY KEY,
  tenant_id          uuid NOT NULL,
  name               jsonb NOT NULL CHECK (name ?& ARRAY['ar', 'fr', 'en'] AND length(name::text) <= 1000),
  time_zone          text NOT NULL CHECK (length(time_zone) <= 64),
  hours              jsonb NOT NULL CHECK (length(hours::text) <= 2000),
  slot_minutes       integer NOT NULL CHECK (slot_minutes BETWEEN 5 AND 240),
  capacity           integer NOT NULL CHECK (capacity BETWEEN 1 AND 100),
  horizon_days       integer NOT NULL CHECK (horizon_days BETWEEN 1 AND 90),
  min_notice_minutes integer NOT NULL CHECK (min_notice_minutes BETWEEN 0 AND 10080),
  max_per_person     integer NOT NULL CHECK (max_per_person BETWEEN 1 AND 5),
  closed_dates       date[] NOT NULL DEFAULT '{}' CHECK (cardinality(closed_dates) <= 400),
  active             boolean NOT NULL DEFAULT true,
  version            integer NOT NULL DEFAULT 1,
  generated_until    date,
  changed_by         uuid NOT NULL,
  changed_at         timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE appointments.office_calendar IS 'P6-DB5. An office''s calendar: hours by ISO day of the week ({"1": [["08:30","12:30"]], ...}), slot length, places per slot, horizon, notice, closed dates (the pack''s holidays and the office''s own closures).';
CREATE INDEX ON appointments.office_calendar (tenant_id) WHERE active;

-- P6-DB6. Public: times and how many places are left, no personal data.
CREATE TABLE appointments.slot (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL,
  office_id  uuid NOT NULL REFERENCES appointments.office_calendar (office_id),
  starts_at  timestamptz NOT NULL,
  ends_at    timestamptz NOT NULL,
  capacity   integer NOT NULL CHECK (capacity BETWEEN 1 AND 100),
  booked     integer NOT NULL DEFAULT 0,
  closed     boolean NOT NULL DEFAULT false,
  UNIQUE (office_id, starts_at),
  CHECK (ends_at > starts_at),
  CONSTRAINT slot_booked_check CHECK (booked BETWEEN 0 AND capacity)
);
COMMENT ON TABLE appointments.slot IS 'P6-DB6. A time at an office with a number of places. Closed slots (outside a changed calendar) keep their bookings and take no new ones.';
CREATE INDEX slot_open_idx ON appointments.slot (office_id, starts_at) WHERE NOT closed;

-- P6-DB7. Personal: the applicant sees theirs, the office's staff see the office's.
CREATE TABLE appointments.appointment (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reference   text NOT NULL UNIQUE CHECK (reference ~ '^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$'),
  tenant_id   uuid NOT NULL,
  office_id   uuid NOT NULL,
  slot_id     uuid NOT NULL REFERENCES appointments.slot (id),
  person_id   uuid NOT NULL,
  case_id     uuid,
  state       text NOT NULL CHECK (state IN ('booked', 'cancelled', 'attended', 'no-show')),
  version     integer NOT NULL DEFAULT 1,
  created_at  timestamptz NOT NULL,
  updated_at  timestamptz NOT NULL
);
COMMENT ON TABLE appointments.appointment IS 'P6-DB7. An appointment at an office''s slot. case_id refers to a case of the cases module (checked by the API: the applicant''s own open case at this office); it is never joined.';
COMMENT ON COLUMN appointments.appointment.case_id IS 'A case of the cases module, by reference (ADR-001).';
CREATE UNIQUE INDEX appointment_once_per_slot ON appointments.appointment (slot_id, person_id) WHERE state = 'booked';
CREATE INDEX ON appointments.appointment (person_id, office_id) WHERE state = 'booked';
CREATE INDEX ON appointments.appointment (office_id, slot_id);

CREATE TABLE appointments.appointment_event (
  appointment_id uuid NOT NULL REFERENCES appointments.appointment (id),
  seq            integer NOT NULL CHECK (seq >= 1),
  at             timestamptz NOT NULL,
  actor_kind     text NOT NULL CHECK (actor_kind IN ('applicant', 'staff')),
  actor_id       uuid NOT NULL,
  kind           text NOT NULL CHECK (kind IN ('booked', 'rescheduled', 'cancelled', 'attended', 'no-show')),
  slot_id        uuid NOT NULL,
  from_slot_id   uuid,
  reason         text CHECK (reason IN ('applicant-request', 'office-unavailable', 'duplicate', 'other')),
  PRIMARY KEY (appointment_id, seq),
  CHECK ((kind = 'rescheduled') = (from_slot_id IS NOT NULL)),
  CHECK ((kind = 'cancelled') = (reason IS NOT NULL))
);
COMMENT ON TABLE appointments.appointment_event IS 'Append-only history of each appointment: who did what, when, from which slot to which.';
CREATE FUNCTION appointments.refuse_change() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  RAISE EXCEPTION 'appointments.appointment_event is append-only' USING ERRCODE = '55000';
END $$;
CREATE TRIGGER appointment_event_append_only BEFORE UPDATE OR DELETE ON appointments.appointment_event FOR EACH ROW EXECUTE FUNCTION appointments.refuse_change();
CREATE TRIGGER appointment_event_no_truncate BEFORE TRUNCATE ON appointments.appointment_event FOR EACH STATEMENT EXECUTE FUNCTION appointments.refuse_change();

CREATE TABLE appointments.outbox (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_type      text NOT NULL CHECK (event_type IN ('appointment.booked', 'appointment.rescheduled', 'appointment.cancelled', 'appointment.attended', 'appointment.no-show')),
  appointment_id  uuid NOT NULL,
  seq             integer NOT NULL,
  payload         jsonb NOT NULL CHECK (length(payload::text) <= 2000),
  created_at      timestamptz NOT NULL DEFAULT now(),
  published_at    timestamptz,
  attempts        integer NOT NULL DEFAULT 0,
  UNIQUE (appointment_id, seq)
);
COMMENT ON TABLE appointments.outbox IS 'Transactional outbox (ADR-008). Payload: references (appointment, tenant, office, person, case, slot) and times. No names, no contact details.';
CREATE INDEX ON appointments.outbox (id) WHERE published_at IS NULL;

ALTER TABLE appointments.office_calendar   ENABLE ROW LEVEL SECURITY;
ALTER TABLE appointments.slot              ENABLE ROW LEVEL SECURITY;
ALTER TABLE appointments.appointment       ENABLE ROW LEVEL SECURITY;
ALTER TABLE appointments.appointment_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE appointments.outbox            ENABLE ROW LEVEL SECURITY;
CREATE POLICY calendar_public ON appointments.office_calendar FOR SELECT USING (true);
CREATE POLICY slot_public ON appointments.slot FOR SELECT USING (true);
-- The applicant acting as a citizen (no tenant in the request), or staff of the appointment's office.
CREATE POLICY appointment_visible ON appointments.appointment FOR SELECT USING (
  (appointments.current_tenant() IS NULL AND person_id = appointments.current_person())
  OR appointments.staff_of(tenant_id, office_id));
CREATE POLICY appointment_event_visible ON appointments.appointment_event FOR SELECT
  USING (EXISTS (SELECT 1 FROM appointments.appointment a WHERE a.id = appointment_id));
-- No policy on the outbox: the application role cannot read it (the relay gets its own grant in week 6).

-- Hours: {"1".."7": [["HH:MM","HH:MM"], ...]}, at most four ranges a day, in order, not overlapping, each long
-- enough for one slot.
CREATE FUNCTION appointments.check_hours(p_hours jsonb, p_slot integer) RETURNS void
  LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, appointments AS $$
DECLARE
  k text;
  v jsonb;
  r jsonb;
  a integer;
  b integer;
  prev integer;
BEGIN
  IF p_hours IS NULL OR jsonb_typeof(p_hours) <> 'object' THEN
    RAISE EXCEPTION 'hours: an object by ISO day of the week, "1" (Monday) to "7" (Sunday)' USING ERRCODE = '22023';
  END IF;
  FOR k, v IN SELECT * FROM jsonb_each(p_hours) LOOP
    IF k !~ '^[1-7]$' OR jsonb_typeof(v) <> 'array' OR jsonb_array_length(v) > 4 THEN
      RAISE EXCEPTION 'hours: day % must be "1" to "7" with at most four ranges', k USING ERRCODE = '22023';
    END IF;
    prev := -1;
    FOR r IN SELECT value FROM jsonb_array_elements(v) LOOP
      IF jsonb_typeof(r) <> 'array' OR jsonb_array_length(r) <> 2 OR jsonb_typeof(r -> 0) <> 'string' OR jsonb_typeof(r -> 1) <> 'string'
         OR (r ->> 0) !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' OR (r ->> 1) !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' THEN
        RAISE EXCEPTION 'hours: day % has a range that is not ["HH:MM", "HH:MM"]', k USING ERRCODE = '22023';
      END IF;
      a := minutes(r ->> 0);
      b := minutes(r ->> 1);
      IF b - a < p_slot OR a < prev THEN
        RAISE EXCEPTION 'hours: on day % each range holds at least one slot, in order, without overlap', k USING ERRCODE = '22023';
      END IF;
      prev := b;
    END LOOP;
  END LOOP;
END $$;

-- Makes the calendar's slots for the local days p_from to p_until. With p_reopen (a changed calendar) a slot that
-- exists again is reopened with the new capacity, never below its bookings; otherwise existing slots are left as they are.
CREATE FUNCTION appointments.generate_slots(p_cal appointments.office_calendar, p_from date, p_until date, p_reopen boolean) RETURNS integer
  LANGUAGE plpgsql SET search_path = pg_catalog, appointments AS $$
DECLARE
  d date;
  r jsonb;
  m integer;
  b integer;
  s timestamptz;
  n integer := 0;
BEGIN
  FOR d IN SELECT g::date FROM generate_series(p_from::timestamp, p_until::timestamp, interval '1 day') g LOOP
    CONTINUE WHEN d = ANY (p_cal.closed_dates);
    FOR r IN SELECT value FROM jsonb_array_elements(coalesce(p_cal.hours -> extract(isodow FROM d)::integer::text, '[]'::jsonb)) LOOP
      m := minutes(r ->> 0);
      b := minutes(r ->> 1);
      WHILE m + p_cal.slot_minutes <= b LOOP
        s := (d + make_interval(mins => m)) AT TIME ZONE p_cal.time_zone;
        IF p_reopen THEN
          INSERT INTO slot AS x (tenant_id, office_id, starts_at, ends_at, capacity)
          VALUES (p_cal.tenant_id, p_cal.office_id, s, s + make_interval(mins => p_cal.slot_minutes), p_cal.capacity)
          ON CONFLICT (office_id, starts_at) DO UPDATE
            SET closed = false, capacity = greatest(EXCLUDED.capacity, x.booked),
                ends_at = CASE WHEN x.booked > 0 THEN x.ends_at ELSE EXCLUDED.ends_at END;
        ELSE
          INSERT INTO slot (tenant_id, office_id, starts_at, ends_at, capacity)
          VALUES (p_cal.tenant_id, p_cal.office_id, s, s + make_interval(mins => p_cal.slot_minutes), p_cal.capacity)
          ON CONFLICT (office_id, starts_at) DO NOTHING;
        END IF;
        n := n + 1;
        m := m + p_cal.slot_minutes;
      END LOOP;
    END LOOP;
  END LOOP;
  RETURN n;
END $$;

-- The institution's administrator, or a supervisor of the office, sets its calendar. The API has checked that the
-- office is an organisation unit of the caller's institution; the database keeps an office in one institution.
-- Future slots are closed, then those the new calendar has are reopened: bookings are never lost, and a booked time
-- the new calendar no longer has stays closed (the office sees it and decides).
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

-- Makes the slots of the days that came into the horizon since the last call (once a day per office; then nothing).
CREATE FUNCTION appointments.ensure_slots(p_office uuid) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, appointments AS $$
DECLARE
  v_cal   office_calendar;
  v_today date;
BEGIN
  SELECT * INTO v_cal FROM office_calendar c WHERE c.office_id = p_office;
  IF NOT FOUND OR NOT v_cal.active THEN RETURN; END IF;
  v_today := (now() AT TIME ZONE v_cal.time_zone)::date;
  IF v_cal.generated_until >= v_today + v_cal.horizon_days THEN RETURN; END IF;
  SELECT * INTO v_cal FROM office_calendar c WHERE c.office_id = p_office FOR UPDATE;
  IF NOT v_cal.active OR v_cal.generated_until >= v_today + v_cal.horizon_days THEN RETURN; END IF;
  PERFORM generate_slots(v_cal, greatest(v_today, coalesce(v_cal.generated_until + 1, v_today)), v_today + v_cal.horizon_days, false);
  UPDATE office_calendar c SET generated_until = v_today + v_cal.horizon_days WHERE c.office_id = p_office;
END $$;

CREATE FUNCTION appointments.log_change(p_appt appointments.appointment, p_seq integer, p_at timestamptz, p_actor_kind text, p_actor uuid,
    p_kind text, p_slot uuid, p_from_slot uuid, p_reason text, p_starts_at timestamptz) RETURNS void
  LANGUAGE plpgsql SET search_path = pg_catalog, appointments AS $$
BEGIN
  INSERT INTO appointment_event (appointment_id, seq, at, actor_kind, actor_id, kind, slot_id, from_slot_id, reason)
  VALUES (p_appt.id, p_seq, p_at, p_actor_kind, p_actor, p_kind, p_slot, p_from_slot, p_reason);
  INSERT INTO outbox (event_type, appointment_id, seq, payload)
  VALUES ('appointment.' || p_kind, p_appt.id, p_seq, jsonb_strip_nulls(jsonb_build_object(
    'appointmentId', p_appt.id, 'tenantId', p_appt.tenant_id, 'officeId', p_appt.office_id, 'personId', p_appt.person_id,
    'caseId', p_appt.case_id, 'slotId', p_slot, 'startsAt', utc_text(p_starts_at), 'state', p_appt.state, 'reason', p_reason, 'seq', p_seq)));
END $$;

-- A citizen books a place for themself. With a case, the API has checked it is their open case at this office.
CREATE FUNCTION appointments.book(p_slot uuid, p_case uuid) RETURNS TABLE (id uuid, reference text, version integer)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, appointments AS $$
DECLARE
  v_person uuid := current_person();
  v_slot   slot;
  v_cal    office_calendar;
  v_appt   appointment;
  v_ref    text;
  v_at     timestamptz;
BEGIN
  IF v_person IS NULL OR current_tenant() IS NOT NULL THEN
    RAISE EXCEPTION 'an appointment is booked by a citizen for themself' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_slot FROM slot s WHERE s.id = p_slot;
  IF NOT FOUND THEN RAISE EXCEPTION 'slot not found' USING ERRCODE = '42704'; END IF;
  SELECT * INTO v_cal FROM office_calendar c WHERE c.office_id = v_slot.office_id FOR SHARE;
  IF NOT v_cal.active THEN RAISE EXCEPTION 'this office takes no appointments now' USING ERRCODE = '55000'; END IF;
  -- One person at one office at a time, so the limit below holds under concurrent requests.
  PERFORM pg_advisory_xact_lock(hashtextextended('appointments:' || v_person::text || ':' || v_slot.office_id::text, 0));
  IF (SELECT count(*) FROM appointment a JOIN slot s ON s.id = a.slot_id
       WHERE a.person_id = v_person AND a.office_id = v_slot.office_id AND a.state = 'booked' AND s.starts_at > now()) >= v_cal.max_per_person THEN
    RAISE EXCEPTION 'you already have the most appointments this office allows' USING ERRCODE = '54000';
  END IF;
  -- The place: one conditional update. A concurrent booking of the last place waits for this row and then finds it full.
  UPDATE slot s SET booked = s.booked + 1
   WHERE s.id = p_slot AND NOT s.closed AND s.booked < s.capacity AND s.starts_at >= now() + make_interval(mins => v_cal.min_notice_minutes)
  RETURNING * INTO v_slot;
  IF NOT FOUND THEN RAISE EXCEPTION 'this time is not available' USING ERRCODE = '55000'; END IF;
  -- A reference people can read out (48 random bits), not one already used.
  LOOP
    v_ref := regexp_replace(upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 12)), '^(.{4})(.{4})(.{4})$', '\1-\2-\3');
    EXIT WHEN NOT EXISTS (SELECT 1 FROM appointment a WHERE a.reference = v_ref);
  END LOOP;
  v_at := clock_timestamp();
  INSERT INTO appointment (reference, tenant_id, office_id, slot_id, person_id, case_id, state, created_at, updated_at)
  VALUES (v_ref, v_slot.tenant_id, v_slot.office_id, p_slot, v_person, p_case, 'booked', v_at, v_at)
  RETURNING * INTO v_appt;
  PERFORM log_change(v_appt, 1, v_at, 'applicant', v_person, 'booked', p_slot, NULL, NULL, v_slot.starts_at);
  RETURN QUERY SELECT v_appt.id, v_appt.reference, v_appt.version;
END $$;

-- The appointment, locked, if the caller is its applicant (as a citizen) or staff of its office; else "not found".
CREATE FUNCTION appointments.locked_for_caller(p_appt uuid) RETURNS appointments.appointment
  LANGUAGE plpgsql SET search_path = pg_catalog, appointments AS $$
DECLARE
  v_appt appointment;
BEGIN
  IF current_person() IS NULL THEN RAISE EXCEPTION 'no caller' USING ERRCODE = '42501'; END IF;
  SELECT * INTO v_appt FROM appointment a WHERE a.id = p_appt;
  IF NOT FOUND OR NOT ((current_tenant() IS NULL AND v_appt.person_id = current_person()) OR staff_of(v_appt.tenant_id, v_appt.office_id)) THEN
    RAISE EXCEPTION 'appointment not found' USING ERRCODE = '42704';
  END IF;
  PERFORM 1 FROM office_calendar c WHERE c.office_id = v_appt.office_id FOR SHARE;
  SELECT * INTO v_appt FROM appointment a WHERE a.id = p_appt FOR UPDATE;
  RETURN v_appt;
END $$;

-- The applicant or the office's staff move a booked, future appointment to another slot of the same office.
CREATE FUNCTION appointments.reschedule(p_appt uuid, p_expected_version integer, p_slot uuid) RETURNS TABLE (version integer, seq integer)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, appointments AS $$
DECLARE
  v_appt  appointment := locked_for_caller(p_appt);
  v_cal   office_calendar;
  v_old   slot;
  v_new   slot;
  v_at    timestamptz;
  v_seq   integer;
BEGIN
  SELECT * INTO v_cal FROM office_calendar c WHERE c.office_id = v_appt.office_id;
  IF v_appt.version <> p_expected_version OR v_appt.state <> 'booked' THEN
    RAISE EXCEPTION 'the appointment has changed: version %, %', v_appt.version, v_appt.state USING ERRCODE = '55000';
  END IF;
  IF NOT v_cal.active THEN RAISE EXCEPTION 'this office takes no appointments now' USING ERRCODE = '55000'; END IF;
  SELECT * INTO v_new FROM slot s WHERE s.id = p_slot;
  IF NOT FOUND OR v_new.office_id <> v_appt.office_id THEN RAISE EXCEPTION 'slot not found' USING ERRCODE = '42704'; END IF;
  IF p_slot = v_appt.slot_id THEN RAISE EXCEPTION 'the appointment is already at this time' USING ERRCODE = '22023'; END IF;
  -- Both slots, in id order: two appointments swapping times cannot deadlock.
  PERFORM 1 FROM slot s WHERE s.id IN (v_appt.slot_id, p_slot) ORDER BY s.id FOR UPDATE;
  SELECT * INTO v_old FROM slot s WHERE s.id = v_appt.slot_id;
  IF v_old.starts_at <= now() THEN RAISE EXCEPTION 'a past appointment is not moved' USING ERRCODE = '55000'; END IF;
  UPDATE slot s SET booked = s.booked + 1
   WHERE s.id = p_slot AND NOT s.closed AND s.booked < s.capacity AND s.starts_at >= now() + make_interval(mins => v_cal.min_notice_minutes)
  RETURNING * INTO v_new;
  IF NOT FOUND THEN RAISE EXCEPTION 'this time is not available' USING ERRCODE = '55000'; END IF;
  UPDATE slot s SET booked = s.booked - 1 WHERE s.id = v_old.id;
  v_at := clock_timestamp();
  UPDATE appointment a SET slot_id = p_slot, version = a.version + 1, updated_at = v_at WHERE a.id = p_appt RETURNING * INTO v_appt;
  v_seq := (SELECT max(e.seq) FROM appointment_event e WHERE e.appointment_id = p_appt) + 1;
  PERFORM log_change(v_appt, v_seq, v_at, CASE WHEN current_tenant() IS NULL THEN 'applicant' ELSE 'staff' END, current_person(),
                 'rescheduled', p_slot, v_old.id, NULL, v_new.starts_at);
  RETURN QUERY SELECT v_appt.version, v_seq;
END $$;

-- The applicant or the office's staff cancel a booked, future appointment; its place is free again. Staff give a
-- reason. Cancelling a cancelled appointment changes nothing.
CREATE FUNCTION appointments.cancel(p_appt uuid, p_reason text) RETURNS TABLE (version integer, seq integer)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, appointments AS $$
DECLARE
  v_appt   appointment := locked_for_caller(p_appt);
  v_staff  boolean := current_tenant() IS NOT NULL;
  v_reason text := CASE WHEN current_tenant() IS NULL THEN 'applicant-request' ELSE p_reason END;
  v_slot   slot;
  v_at     timestamptz;
  v_seq    integer;
BEGIN
  IF v_staff AND (p_reason IS NULL OR p_reason NOT IN ('applicant-request', 'office-unavailable', 'duplicate', 'other')) THEN
    RAISE EXCEPTION 'staff give a reason: applicant-request, office-unavailable, duplicate or other' USING ERRCODE = '22023';
  END IF;
  IF v_appt.state = 'cancelled' THEN
    RETURN QUERY SELECT v_appt.version, NULL::integer;
    RETURN;
  END IF;
  IF v_appt.state <> 'booked' THEN RAISE EXCEPTION 'an appointment that took place or was missed is not cancelled' USING ERRCODE = '55000'; END IF;
  SELECT * INTO v_slot FROM slot s WHERE s.id = v_appt.slot_id FOR UPDATE;
  IF v_slot.starts_at <= now() THEN RAISE EXCEPTION 'the appointment''s time has passed' USING ERRCODE = '55000'; END IF;
  UPDATE slot s SET booked = s.booked - 1 WHERE s.id = v_slot.id;
  v_at := clock_timestamp();
  UPDATE appointment a SET state = 'cancelled', version = a.version + 1, updated_at = v_at WHERE a.id = p_appt RETURNING * INTO v_appt;
  v_seq := (SELECT max(e.seq) FROM appointment_event e WHERE e.appointment_id = p_appt) + 1;
  PERFORM log_change(v_appt, v_seq, v_at, CASE WHEN v_staff THEN 'staff' ELSE 'applicant' END, current_person(), 'cancelled', v_slot.id, NULL, v_reason, v_slot.starts_at);
  RETURN QUERY SELECT v_appt.version, v_seq;
END $$;

-- The office's staff record, once the time has come, whether the applicant came.
CREATE FUNCTION appointments.record_attendance(p_appt uuid, p_expected_version integer, p_state text) RETURNS TABLE (version integer, seq integer)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, appointments AS $$
DECLARE
  v_appt appointment := locked_for_caller(p_appt);
  v_slot slot;
  v_at   timestamptz;
  v_seq  integer;
BEGIN
  IF current_tenant() IS NULL THEN RAISE EXCEPTION 'the office''s staff record attendance' USING ERRCODE = '42501'; END IF;
  IF p_state NOT IN ('attended', 'no-show') THEN RAISE EXCEPTION 'attended or no-show' USING ERRCODE = '22023'; END IF;
  IF v_appt.version <> p_expected_version OR v_appt.state <> 'booked' THEN
    RAISE EXCEPTION 'the appointment has changed: version %, %', v_appt.version, v_appt.state USING ERRCODE = '55000';
  END IF;
  SELECT * INTO v_slot FROM slot s WHERE s.id = v_appt.slot_id;
  IF v_slot.starts_at > now() THEN RAISE EXCEPTION 'the appointment''s time has not come' USING ERRCODE = '55000'; END IF;
  v_at := clock_timestamp();
  UPDATE appointment a SET state = p_state, version = a.version + 1, updated_at = v_at WHERE a.id = p_appt RETURNING * INTO v_appt;
  v_seq := (SELECT max(e.seq) FROM appointment_event e WHERE e.appointment_id = p_appt) + 1;
  PERFORM log_change(v_appt, v_seq, v_at, 'staff', current_person(), p_state, v_slot.id, NULL, NULL, v_slot.starts_at);
  RETURN QUERY SELECT v_appt.version, v_seq;
END $$;

REVOKE ALL ON FUNCTION appointments.check_hours(jsonb, integer), appointments.generate_slots(appointments.office_calendar, date, date, boolean),
  appointments.log_change(appointments.appointment, integer, timestamptz, text, uuid, text, uuid, uuid, text, timestamptz),
  appointments.locked_for_caller(uuid),
  appointments.set_calendar(uuid, integer, jsonb, text, jsonb, integer, integer, integer, integer, integer, date[], boolean),
  appointments.ensure_slots(uuid), appointments.book(uuid, uuid), appointments.reschedule(uuid, integer, uuid),
  appointments.cancel(uuid, text), appointments.record_attendance(uuid, integer, text) FROM PUBLIC;
GRANT USAGE ON SCHEMA appointments TO civora_core_app;
GRANT SELECT ON appointments.office_calendar, appointments.slot, appointments.appointment, appointments.appointment_event TO civora_core_app;
GRANT EXECUTE ON FUNCTION appointments.current_person(), appointments.current_tenant(), appointments.current_is_tenant_admin(),
  appointments.current_units(), appointments.current_supervised(), appointments.staff_of(uuid, uuid),
  appointments.set_calendar(uuid, integer, jsonb, text, jsonb, integer, integer, integer, integer, integer, date[], boolean),
  appointments.ensure_slots(uuid), appointments.book(uuid, uuid), appointments.reschedule(uuid, integer, uuid),
  appointments.cancel(uuid, text), appointments.record_attendance(uuid, integer, text) TO civora_core_app;

-- Down Migration
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM appointments.appointment) THEN
    RAISE EXCEPTION 'appointments exist; going below week 5 would lose them' USING ERRCODE = '55000';
  END IF;
END $$;
DROP SCHEMA appointments CASCADE;
