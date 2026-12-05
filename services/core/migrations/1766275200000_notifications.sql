-- Up Migration
-- Phase 6 week 6 (P6-D5, P6-F8, P6-DB8, P6-DB9, P6-A3; doc docs/phase-6/06). Notifications from the outbox events of
-- the cases and appointments modules:
--   * each source module's outbox gets a relay interface: events are claimed for a short lease (FOR UPDATE SKIP LOCKED,
--     so several API instances share the work), handed to the consumers, then marked published. An event whose lease
--     ends without being marked is claimed again: delivery is at least once, and the consumer is idempotent;
--   * notifications.template (P6-DB9): versioned, append-only texts by key, channel and language;
--   * notifications.message (P6-DB8): one row per event, recipient and channel, unique by event and channel. It holds
--     the template key and the event's references (no text, no address): the text is rendered in the reader's or the
--     recipient's language when read or sent, and the address is looked up at sending, never copied.

-- ---------------------------------------------------------------- the relay interface of the source outboxes
ALTER TABLE cases.outbox ADD COLUMN claimed_until timestamptz;
ALTER TABLE appointments.outbox ADD COLUMN claimed_until timestamptz;

-- Claims up to p_limit unpublished events for p_lease_seconds, oldest first. Adds what consumers need and the event
-- does not carry: the applicant, the case's reference, and the public status before this event (from the earlier
-- events of the case; outbox rows are kept after publication).
CREATE FUNCTION cases.claim_outbox(p_limit integer, p_lease_seconds integer)
  RETURNS TABLE (id bigint, event_type text, aggregate_id uuid, seq integer, payload jsonb, created_at timestamptz)
  LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, cases AS $$
  WITH c AS (
    SELECT o.id FROM outbox o
     WHERE o.published_at IS NULL AND (o.claimed_until IS NULL OR o.claimed_until < now())
     ORDER BY o.id LIMIT least(greatest(p_limit, 1), 1000) FOR UPDATE SKIP LOCKED),
  u AS (
    UPDATE outbox o SET claimed_until = now() + make_interval(secs => least(greatest(p_lease_seconds, 5), 3600)), attempts = o.attempts + 1
      FROM c WHERE o.id = c.id
    RETURNING o.id, o.event_type, o.case_id, o.seq, o.payload, o.created_at)
  SELECT u.id, u.event_type, u.case_id, u.seq,
         u.payload || jsonb_build_object('applicantId', k.applicant_id, 'reference', k.reference,
           'previousPublicStatus', (SELECT p.payload ->> 'publicStatus' FROM outbox p
                                     WHERE p.case_id = u.case_id AND p.seq < u.seq AND p.payload ? 'publicStatus'
                                     ORDER BY p.seq DESC LIMIT 1)),
         u.created_at
    FROM u JOIN "case" k ON k.id = u.case_id
   ORDER BY u.id
$$;

CREATE FUNCTION cases.outbox_published(p_ids bigint[]) RETURNS integer
  LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, cases AS $$
  WITH u AS (UPDATE outbox o SET published_at = now(), claimed_until = NULL WHERE o.id = ANY (p_ids) AND o.published_at IS NULL RETURNING 1)
  SELECT count(*)::integer FROM u
$$;

-- The same for appointments: the reference, the office's name and time zone, and who made the change.
CREATE FUNCTION appointments.claim_outbox(p_limit integer, p_lease_seconds integer)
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

CREATE FUNCTION appointments.outbox_published(p_ids bigint[]) RETURNS integer
  LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, appointments AS $$
  WITH u AS (UPDATE outbox o SET published_at = now(), claimed_until = NULL WHERE o.id = ANY (p_ids) AND o.published_at IS NULL RETURNING 1)
  SELECT count(*)::integer FROM u
$$;

REVOKE ALL ON FUNCTION cases.claim_outbox(integer, integer), cases.outbox_published(bigint[]),
  appointments.claim_outbox(integer, integer), appointments.outbox_published(bigint[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cases.claim_outbox(integer, integer), cases.outbox_published(bigint[]),
  appointments.claim_outbox(integer, integer), appointments.outbox_published(bigint[]) TO civora_core_app;

-- ---------------------------------------------------------------- notifications
CREATE SCHEMA notifications;
COMMENT ON SCHEMA notifications IS 'notifications module (Phase 6 week 6): templates and messages from the outbox events of other modules. Owner: notifications only (ADR-001).';

CREATE FUNCTION notifications.current_person() RETURNS uuid LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT nullif(current_setting('app.person_id', true), '')::uuid $$;
CREATE FUNCTION notifications.current_tenant() RETURNS uuid LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT nullif(current_setting('app.tenant_id', true), '')::uuid $$;
CREATE FUNCTION notifications.current_supervised() RETURNS uuid[] LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT coalesce(string_to_array(nullif(current_setting('app.notify_supervised', true), ''), ',')::uuid[], '{}'::uuid[]) $$;

-- P6-DB9. Texts are never changed in place: a new version replaces an old one, so a message can always be shown
-- with the text it was sent with.
CREATE TABLE notifications.template (
  key        text NOT NULL CHECK (key ~ '^[a-z]+\.[a-z-]+$'),
  channel    text NOT NULL CHECK (channel IN ('in-app', 'email', 'sms')),
  locale     text NOT NULL CHECK (locale IN ('ar', 'fr', 'en')),
  version    integer NOT NULL CHECK (version >= 1),
  subject    text CHECK (length(subject) <= 200),
  body       text NOT NULL CHECK (length(body) BETWEEN 1 AND 2000),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (key, channel, locale, version),
  CHECK ((channel = 'sms') = (subject IS NULL)),
  CHECK (channel <> 'sms' OR length(body) <= 300)
);
COMMENT ON TABLE notifications.template IS 'P6-DB9. Message texts by key, channel and language, versioned and append-only. Placeholders: {reference}, {office}, {date}, {time}.';
CREATE FUNCTION notifications.refuse_change() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: add a new version', TG_TABLE_NAME USING ERRCODE = '55000';
END $$;
CREATE TRIGGER template_append_only BEFORE UPDATE OR DELETE ON notifications.template FOR EACH ROW EXECUTE FUNCTION notifications.refuse_change();
CREATE TRIGGER template_no_truncate BEFORE TRUNCATE ON notifications.template FOR EACH STATEMENT EXECUTE FUNCTION notifications.refuse_change();

-- P6-DB8. A citizen's messages (person_id) or an office's (office_id: its supervisors, in the Workspace only).
CREATE TABLE notifications.message (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid,
  person_id        uuid,
  office_id        uuid,
  source           text NOT NULL CHECK (source IN ('cases', 'appointments')),
  source_event_id  bigint NOT NULL,
  event_type       text NOT NULL CHECK (length(event_type) <= 64),
  subject_kind     text NOT NULL CHECK (subject_kind IN ('case', 'appointment')),
  subject_id       uuid NOT NULL,
  template_key     text NOT NULL,
  params           jsonb NOT NULL CHECK (jsonb_typeof(params) = 'object' AND length(params::text) <= 2000),
  channel          text NOT NULL CHECK (channel IN ('in-app', 'email', 'sms')),
  state            text NOT NULL CHECK (state IN ('pending', 'sent', 'skipped', 'failed')),
  occurred_at      timestamptz NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT clock_timestamp(),
  attempts         integer NOT NULL DEFAULT 0,
  next_attempt_at  timestamptz,
  sent_at          timestamptz,
  sent_locale      text CHECK (sent_locale IN ('ar', 'fr', 'en')),
  template_version integer,
  last_error       text CHECK (length(last_error) <= 200),
  read_at          timestamptz,
  UNIQUE (source, source_event_id, channel),
  CHECK ((person_id IS NULL) <> (office_id IS NULL)),
  CHECK (office_id IS NULL OR (channel = 'in-app' AND tenant_id IS NOT NULL)),
  CHECK (state <> 'sent' OR sent_at IS NOT NULL),
  CHECK (state <> 'pending' OR (channel <> 'in-app' AND next_attempt_at IS NOT NULL))
);
COMMENT ON TABLE notifications.message IS 'P6-DB8. One message per outbox event and channel (idempotent consumer). Holds the template key and references only: the text is rendered when read or sent, the address looked up when sent.';
CREATE INDEX message_inbox_idx ON notifications.message (person_id, created_at DESC) WHERE channel = 'in-app' AND person_id IS NOT NULL;
CREATE INDEX message_office_idx ON notifications.message (office_id, created_at DESC) WHERE office_id IS NOT NULL;
CREATE INDEX message_due_idx ON notifications.message (next_attempt_at) WHERE state = 'pending';
CREATE INDEX message_event_idx ON notifications.message (source, source_event_id);

ALTER TABLE notifications.template ENABLE ROW LEVEL SECURITY;
ALTER TABLE notifications.message  ENABLE ROW LEVEL SECURITY;
CREATE POLICY template_public ON notifications.template FOR SELECT USING (true);
-- The citizen sees their own messages (and whether the e-mail and SMS went); the office's supervisors its messages.
CREATE POLICY message_mine ON notifications.message FOR SELECT
  USING (notifications.current_tenant() IS NULL AND person_id = notifications.current_person());
CREATE POLICY message_office ON notifications.message FOR SELECT
  USING (office_id IS NOT NULL AND tenant_id = notifications.current_tenant() AND office_id = ANY (notifications.current_supervised()));

-- The consumer records an event's messages; a repeated event adds nothing. Returns how many were added.
CREATE FUNCTION notifications.record_messages(p_messages jsonb) RETURNS integer
  LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, notifications AS $$
  WITH i AS (
    INSERT INTO message (tenant_id, person_id, office_id, source, source_event_id, event_type, subject_kind, subject_id, template_key, params,
                         channel, state, occurred_at, next_attempt_at, sent_at, last_error)
    SELECT m.tenant_id, m.person_id, m.office_id, m.source, m.source_event_id, m.event_type, m.subject_kind, m.subject_id, m.template_key,
           coalesce(m.params, '{}'), m.channel, m.state, m.occurred_at,
           CASE WHEN m.state = 'pending' THEN clock_timestamp() END,
           CASE WHEN m.state = 'sent' THEN clock_timestamp() END,
           m.last_error
      FROM jsonb_to_recordset(p_messages) AS m(tenant_id uuid, person_id uuid, office_id uuid, source text, source_event_id bigint, event_type text,
                                               subject_kind text, subject_id uuid, template_key text, params jsonb, channel text, state text,
                                               occurred_at timestamptz, last_error text)
     WHERE m.state IN ('pending', 'sent', 'skipped') AND (m.state = 'sent') = (m.channel = 'in-app')
    ON CONFLICT (source, source_event_id, channel) DO NOTHING
    RETURNING 1)
  SELECT count(*)::integer FROM i
$$;

-- E-mails and SMS due for sending, claimed for a lease (several instances share the work).
CREATE FUNCTION notifications.claim_due(p_limit integer, p_lease_seconds integer)
  RETURNS TABLE (id uuid, person_id uuid, template_key text, params jsonb, channel text, attempts integer, subject_id uuid)
  LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, notifications AS $$
  WITH c AS (
    SELECT m.id FROM message m WHERE m.state = 'pending' AND m.next_attempt_at <= now()
     ORDER BY m.next_attempt_at LIMIT least(greatest(p_limit, 1), 1000) FOR UPDATE SKIP LOCKED)
  UPDATE message m SET next_attempt_at = now() + make_interval(secs => least(greatest(p_lease_seconds, 5), 3600)), attempts = m.attempts + 1
    FROM c WHERE m.id = c.id
  RETURNING m.id, m.person_id, m.template_key, m.params, m.channel, m.attempts, m.subject_id
$$;

CREATE FUNCTION notifications.mark_sent(p_id uuid, p_locale text, p_version integer) RETURNS void
  LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, notifications AS $$
  UPDATE message m SET state = 'sent', sent_at = clock_timestamp(), sent_locale = p_locale, template_version = p_version, last_error = NULL, next_attempt_at = NULL
   WHERE m.id = p_id AND m.state = 'pending'
$$;

-- Not sent: tried again at p_retry_at, or given up ('failed', or 'skipped' when there is nobody or no channel to send to).
CREATE FUNCTION notifications.mark_unsent(p_id uuid, p_state text, p_error text, p_retry_at timestamptz) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, notifications AS $$
BEGIN
  IF p_state NOT IN ('pending', 'failed', 'skipped') OR (p_state = 'pending') <> (p_retry_at IS NOT NULL) THEN
    RAISE EXCEPTION 'pending with a retry time, or failed or skipped without one' USING ERRCODE = '22023';
  END IF;
  UPDATE message m SET state = p_state, last_error = left(p_error, 200), next_attempt_at = p_retry_at
   WHERE m.id = p_id AND m.state = 'pending';
END $$;

-- The citizen marks one of their in-app messages as read. False when it is not theirs.
CREATE FUNCTION notifications.mark_read(p_id uuid) RETURNS boolean
  LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, notifications AS $$
  WITH u AS (
    UPDATE message m SET read_at = coalesce(m.read_at, clock_timestamp())
     WHERE m.id = p_id AND m.channel = 'in-app' AND current_tenant() IS NULL AND m.person_id = current_person() AND current_person() IS NOT NULL
    RETURNING 1)
  SELECT EXISTS (SELECT 1 FROM u)
$$;

REVOKE ALL ON FUNCTION notifications.record_messages(jsonb), notifications.claim_due(integer, integer), notifications.mark_sent(uuid, text, integer),
  notifications.mark_unsent(uuid, text, text, timestamptz), notifications.mark_read(uuid) FROM PUBLIC;
GRANT USAGE ON SCHEMA notifications TO civora_core_app;
GRANT SELECT ON notifications.template, notifications.message TO civora_core_app;
GRANT EXECUTE ON FUNCTION notifications.current_person(), notifications.current_tenant(), notifications.current_supervised(),
  notifications.record_messages(jsonb), notifications.claim_due(integer, integer), notifications.mark_sent(uuid, text, integer),
  notifications.mark_unsent(uuid, text, text, timestamptz), notifications.mark_read(uuid) TO civora_core_app;

-- ---------------------------------------------------------------- templates, version 1 (to be reviewed by native speakers)
INSERT INTO notifications.template (key, channel, locale, version, subject, body) VALUES
-- the case was received
('case.received', 'in-app', 'ar', 1, 'تمّ استلام طلبك', 'استلمنا طلبك رقم {reference} يوم {date}. يمكنك متابعة حالته في فضائك على CIVORA.'),
('case.received', 'in-app', 'fr', 1, 'Votre demande a été reçue', 'Nous avons reçu votre demande {reference} le {date}. Vous pouvez suivre son état dans votre espace CIVORA.'),
('case.received', 'in-app', 'en', 1, 'Your request was received', 'We received your request {reference} on {date}. You can follow it in your CIVORA space.'),
('case.received', 'email', 'ar', 1, 'تمّ استلام طلبك {reference}', 'استلمنا طلبك رقم {reference} يوم {date}. يمكنك متابعة حالته في فضائك على CIVORA.'),
('case.received', 'email', 'fr', 1, 'Votre demande {reference} a été reçue', 'Nous avons reçu votre demande {reference} le {date}. Vous pouvez suivre son état dans votre espace CIVORA.'),
('case.received', 'email', 'en', 1, 'Your request {reference} was received', 'We received your request {reference} on {date}. You can follow it in your CIVORA space.'),
-- the case is being examined
('case.in-analysis', 'in-app', 'ar', 1, 'طلبك قيد الدراسة', 'طلبك رقم {reference} قيد الدراسة منذ {date}. سنُعلمك بكل تغيير في حالته.'),
('case.in-analysis', 'in-app', 'fr', 1, 'Votre demande est en cours d’examen', 'Votre demande {reference} est en cours d’examen depuis le {date}. Nous vous informerons de chaque changement.'),
('case.in-analysis', 'in-app', 'en', 1, 'Your request is being examined', 'Your request {reference} has been under examination since {date}. We will tell you of each change.'),
('case.in-analysis', 'email', 'ar', 1, 'طلبك {reference} قيد الدراسة', 'طلبك رقم {reference} قيد الدراسة منذ {date}. سنُعلمك بكل تغيير في حالته.'),
('case.in-analysis', 'email', 'fr', 1, 'Votre demande {reference} est en cours d’examen', 'Votre demande {reference} est en cours d’examen depuis le {date}. Nous vous informerons de chaque changement.'),
('case.in-analysis', 'email', 'en', 1, 'Your request {reference} is being examined', 'Your request {reference} has been under examination since {date}. We will tell you of each change.'),
-- information is needed from the applicant
('case.information-requested', 'in-app', 'ar', 1, 'طلبك يحتاج إلى معلومات منك', 'يوم {date} طُلبت منك معلومات أو وثائق لطلبك رقم {reference}. اطّلع على التفاصيل وأجب حتى تتواصل دراسة طلبك.'),
('case.information-requested', 'in-app', 'fr', 1, 'Votre demande attend des informations de votre part', 'Le {date}, des informations ou documents ont été demandés pour votre demande {reference}. Consultez le détail et répondez pour que l’examen continue.'),
('case.information-requested', 'in-app', 'en', 1, 'Your request needs information from you', 'On {date}, information or documents were asked for your request {reference}. See the details and answer so the examination can continue.'),
('case.information-requested', 'email', 'ar', 1, 'طلبك {reference} يحتاج إلى معلومات منك', 'يوم {date} طُلبت منك معلومات أو وثائق لطلبك رقم {reference}. اطّلع على التفاصيل في فضائك على CIVORA وأجب حتى تتواصل دراسة طلبك.'),
('case.information-requested', 'email', 'fr', 1, 'Votre demande {reference} attend des informations de votre part', 'Le {date}, des informations ou documents ont été demandés pour votre demande {reference}. Consultez le détail dans votre espace CIVORA et répondez pour que l’examen continue.'),
('case.information-requested', 'email', 'en', 1, 'Your request {reference} needs information from you', 'On {date}, information or documents were asked for your request {reference}. See the details in your CIVORA space and answer so the examination can continue.'),
('case.information-requested', 'sms', 'ar', 1, NULL, 'CIVORA: طلبك {reference} يحتاج إلى معلومات منك. اطّلع على فضائك.'),
('case.information-requested', 'sms', 'fr', 1, NULL, 'CIVORA : votre demande {reference} attend des informations de votre part. Consultez votre espace.'),
('case.information-requested', 'sms', 'en', 1, NULL, 'CIVORA: your request {reference} needs information from you. See your CIVORA space.'),
-- a decision was made
('case.decided', 'in-app', 'ar', 1, 'صدر قرار في طلبك', 'يوم {date} صدر قرار في طلبك رقم {reference}. اطّلع عليه في فضائك على CIVORA.'),
('case.decided', 'in-app', 'fr', 1, 'Une décision a été prise sur votre demande', 'Le {date}, une décision a été prise sur votre demande {reference}. Consultez-la dans votre espace CIVORA.'),
('case.decided', 'in-app', 'en', 1, 'A decision was made on your request', 'On {date}, a decision was made on your request {reference}. See it in your CIVORA space.'),
('case.decided', 'email', 'ar', 1, 'صدر قرار في طلبك {reference}', 'يوم {date} صدر قرار في طلبك رقم {reference}. اطّلع عليه في فضائك على CIVORA.'),
('case.decided', 'email', 'fr', 1, 'Une décision a été prise sur votre demande {reference}', 'Le {date}, une décision a été prise sur votre demande {reference}. Consultez-la dans votre espace CIVORA.'),
('case.decided', 'email', 'en', 1, 'A decision was made on your request {reference}', 'On {date}, a decision was made on your request {reference}. See it in your CIVORA space.'),
('case.decided', 'sms', 'ar', 1, NULL, 'CIVORA: صدر قرار في طلبك {reference}. اطّلع على فضائك.'),
('case.decided', 'sms', 'fr', 1, NULL, 'CIVORA : une décision a été prise sur votre demande {reference}. Consultez votre espace.'),
('case.decided', 'sms', 'en', 1, NULL, 'CIVORA: a decision was made on your request {reference}. See your CIVORA space.'),
-- a document was not accepted
('case.document-refused', 'in-app', 'ar', 1, 'وثيقة لم تُقبل', 'يوم {date} لم تُقبل وثيقة أرسلتها لطلبك رقم {reference}. اطّلع على التفاصيل وأرسلها من جديد.'),
('case.document-refused', 'in-app', 'fr', 1, 'Un document n’a pas été accepté', 'Le {date}, un document envoyé pour votre demande {reference} n’a pas été accepté. Consultez le détail et envoyez-le à nouveau.'),
('case.document-refused', 'in-app', 'en', 1, 'A document was not accepted', 'On {date}, a document sent for your request {reference} was not accepted. See the details and send it again.'),
('case.document-refused', 'email', 'ar', 1, 'وثيقة في طلبك {reference} لم تُقبل', 'يوم {date} لم تُقبل وثيقة أرسلتها لطلبك رقم {reference}. اطّلع على التفاصيل في فضائك على CIVORA وأرسلها من جديد.'),
('case.document-refused', 'email', 'fr', 1, 'Un document de votre demande {reference} n’a pas été accepté', 'Le {date}, un document envoyé pour votre demande {reference} n’a pas été accepté. Consultez le détail dans votre espace CIVORA et envoyez-le à nouveau.'),
('case.document-refused', 'email', 'en', 1, 'A document for your request {reference} was not accepted', 'On {date}, a document sent for your request {reference} was not accepted. See the details in your CIVORA space and send it again.'),
-- for the office's supervisors: a case passed its deadline
('case.overdue', 'in-app', 'ar', 1, 'طلب تجاوز أجله', 'تجاوز الطلب رقم {reference} أجله المحدّد بيوم {date}.'),
('case.overdue', 'in-app', 'fr', 1, 'Une demande a dépassé son délai', 'La demande {reference} a dépassé son délai du {date}.'),
('case.overdue', 'in-app', 'en', 1, 'A request is past its deadline', 'Request {reference} passed its deadline of {date}.'),
-- appointments
('appointment.booked', 'in-app', 'ar', 1, 'تمّ حجز موعدك', 'موعدك رقم {reference} في {office} يوم {date} على الساعة {time}. يمكنك تغييره أو إلغاؤه قبل موعده.'),
('appointment.booked', 'in-app', 'fr', 1, 'Votre rendez-vous est réservé', 'Votre rendez-vous {reference} à {office} est le {date} à {time}. Vous pouvez le déplacer ou l’annuler avant l’heure.'),
('appointment.booked', 'in-app', 'en', 1, 'Your appointment is booked', 'Your appointment {reference} at {office} is on {date} at {time}. You can move or cancel it before then.'),
('appointment.booked', 'email', 'ar', 1, 'تمّ حجز موعدك {reference}', 'موعدك رقم {reference} في {office} يوم {date} على الساعة {time}. يمكنك تغييره أو إلغاؤه من فضائك على CIVORA قبل موعده.'),
('appointment.booked', 'email', 'fr', 1, 'Votre rendez-vous {reference} est réservé', 'Votre rendez-vous {reference} à {office} est le {date} à {time}. Vous pouvez le déplacer ou l’annuler depuis votre espace CIVORA avant l’heure.'),
('appointment.booked', 'email', 'en', 1, 'Your appointment {reference} is booked', 'Your appointment {reference} at {office} is on {date} at {time}. You can move or cancel it from your CIVORA space before then.'),
('appointment.rescheduled', 'in-app', 'ar', 1, 'تغيّر موعدك', 'أصبح موعدك رقم {reference} في {office} يوم {date} على الساعة {time}.'),
('appointment.rescheduled', 'in-app', 'fr', 1, 'Votre rendez-vous a changé', 'Votre rendez-vous {reference} à {office} est désormais le {date} à {time}.'),
('appointment.rescheduled', 'in-app', 'en', 1, 'Your appointment has changed', 'Your appointment {reference} at {office} is now on {date} at {time}.'),
('appointment.rescheduled', 'email', 'ar', 1, 'تغيّر موعدك {reference}', 'أصبح موعدك رقم {reference} في {office} يوم {date} على الساعة {time}.'),
('appointment.rescheduled', 'email', 'fr', 1, 'Votre rendez-vous {reference} a changé', 'Votre rendez-vous {reference} à {office} est désormais le {date} à {time}.'),
('appointment.rescheduled', 'email', 'en', 1, 'Your appointment {reference} has changed', 'Your appointment {reference} at {office} is now on {date} at {time}.'),
('appointment.rescheduled', 'sms', 'ar', 1, NULL, 'CIVORA: أصبح موعدك {reference} يوم {date} على الساعة {time}.'),
('appointment.rescheduled', 'sms', 'fr', 1, NULL, 'CIVORA : votre rendez-vous {reference} est désormais le {date} à {time}.'),
('appointment.rescheduled', 'sms', 'en', 1, NULL, 'CIVORA: your appointment {reference} is now on {date} at {time}.'),
('appointment.cancelled', 'in-app', 'ar', 1, 'أُلغي موعدك', 'أُلغي موعدك رقم {reference} في {office} الذي كان يوم {date} على الساعة {time}. يمكنك حجز موعد آخر.'),
('appointment.cancelled', 'in-app', 'fr', 1, 'Votre rendez-vous est annulé', 'Votre rendez-vous {reference} à {office}, prévu le {date} à {time}, est annulé. Vous pouvez en réserver un autre.'),
('appointment.cancelled', 'in-app', 'en', 1, 'Your appointment is cancelled', 'Your appointment {reference} at {office}, on {date} at {time}, is cancelled. You can book another.'),
('appointment.cancelled', 'email', 'ar', 1, 'أُلغي موعدك {reference}', 'أُلغي موعدك رقم {reference} في {office} الذي كان يوم {date} على الساعة {time}. يمكنك حجز موعد آخر من فضائك على CIVORA.'),
('appointment.cancelled', 'email', 'fr', 1, 'Votre rendez-vous {reference} est annulé', 'Votre rendez-vous {reference} à {office}, prévu le {date} à {time}, est annulé. Vous pouvez en réserver un autre depuis votre espace CIVORA.'),
('appointment.cancelled', 'email', 'en', 1, 'Your appointment {reference} is cancelled', 'Your appointment {reference} at {office}, on {date} at {time}, is cancelled. You can book another from your CIVORA space.'),
('appointment.cancelled', 'sms', 'ar', 1, NULL, 'CIVORA: أُلغي موعدك {reference} يوم {date}. يمكنك حجز موعد آخر.'),
('appointment.cancelled', 'sms', 'fr', 1, NULL, 'CIVORA : votre rendez-vous {reference} du {date} est annulé. Vous pouvez en réserver un autre.'),
('appointment.cancelled', 'sms', 'en', 1, NULL, 'CIVORA: your appointment {reference} on {date} is cancelled. You can book another.');

-- Down Migration
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM notifications.message) THEN
    RAISE EXCEPTION 'messages exist; going below week 6 would lose them' USING ERRCODE = '55000';
  END IF;
END $$;
DROP SCHEMA notifications CASCADE;
DROP FUNCTION cases.claim_outbox(integer, integer), cases.outbox_published(bigint[]),
  appointments.claim_outbox(integer, integer), appointments.outbox_published(bigint[]);
ALTER TABLE cases.outbox DROP COLUMN claimed_until;
ALTER TABLE appointments.outbox DROP COLUMN claimed_until;
