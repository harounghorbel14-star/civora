-- Up Migration
-- Phase 8, week 3 (P8-F1; docs/phase-8/01 §2.4): the payer hears what became of their payment. SIMULATED provider only
-- (founder decision P8-DEC1 (a)). The relay reads the payments outbox through the payments module's public API, as it
-- reads the cases and appointments outboxes (ADR-001, ADR-008); a message is about a payment (its intent's id).
--   - payment.succeeded and payment.failed go to the payer: in the inbox and by e-mail, never by SMS (the payer is
--     paying at that moment). The other changes (sent to the provider, expired, cancelled, a duplicate charge) send
--     nothing to the payer this week: a duplicate charge is refunded in week 4, which tells the payer then.
--   - New placeholder {amount}: the payment's amount in its currency, written in the message's language.
-- Texts are drafts for the native-speaker review (doc phase-6/08 R2), as every other text of the cell.

ALTER TABLE notifications.message DROP CONSTRAINT message_source_check,
  ADD CONSTRAINT message_source_check CHECK (source IN ('cases', 'appointments', 'payments'));
ALTER TABLE notifications.message DROP CONSTRAINT message_subject_kind_check,
  ADD CONSTRAINT message_subject_kind_check CHECK (subject_kind IN ('case', 'appointment', 'payment'));
COMMENT ON TABLE notifications.template IS 'P6-DB9. Message texts by key, channel and language, versioned and append-only. Placeholders: {reference}, {office}, {date}, {time}, {amount}.';

INSERT INTO notifications.template (key, channel, locale, version, subject, body) VALUES
('payment.succeeded', 'in-app', 'ar', 1, 'استُلمت دفعتك', 'استُلمت دفعتك رقم {reference} بمبلغ {amount} يوم {date} على الساعة {time}. يمكنك متابعة طلبك في فضائك على CIVORA.'),
('payment.succeeded', 'in-app', 'fr', 1, 'Votre paiement est reçu', 'Votre paiement {reference} de {amount} a été reçu le {date} à {time}. Vous pouvez suivre votre demande dans votre espace CIVORA.'),
('payment.succeeded', 'in-app', 'en', 1, 'Your payment was received', 'Your payment {reference} of {amount} was received on {date} at {time}. You can follow your request in your CIVORA space.'),
('payment.succeeded', 'email', 'ar', 1, 'استُلمت دفعتك {reference}', 'استُلمت دفعتك رقم {reference} بمبلغ {amount} يوم {date} على الساعة {time}. يمكنك متابعة طلبك في فضائك على CIVORA.'),
('payment.succeeded', 'email', 'fr', 1, 'Votre paiement {reference} est reçu', 'Votre paiement {reference} de {amount} a été reçu le {date} à {time}. Vous pouvez suivre votre demande dans votre espace CIVORA.'),
('payment.succeeded', 'email', 'en', 1, 'Your payment {reference} was received', 'Your payment {reference} of {amount} was received on {date} at {time}. You can follow your request in your CIVORA space.'),
('payment.failed', 'in-app', 'ar', 1, 'لم تتمّ دفعتك', 'رُفضت دفعتك رقم {reference} بمبلغ {amount} يوم {date} على الساعة {time}، ولم يُخصم أي مبلغ. يمكنك المحاولة مجددًا من طلبك في فضائك على CIVORA.'),
('payment.failed', 'in-app', 'fr', 1, 'Votre paiement n’a pas abouti', 'Votre paiement {reference} de {amount} a été refusé le {date} à {time} ; rien n’a été débité. Vous pouvez réessayer depuis votre demande dans votre espace CIVORA.'),
('payment.failed', 'in-app', 'en', 1, 'Your payment did not go through', 'Your payment {reference} of {amount} was declined on {date} at {time}; nothing was charged. You can try again from your request in your CIVORA space.'),
('payment.failed', 'email', 'ar', 1, 'لم تتمّ دفعتك {reference}', 'رُفضت دفعتك رقم {reference} بمبلغ {amount} يوم {date} على الساعة {time}، ولم يُخصم أي مبلغ. يمكنك المحاولة مجددًا من طلبك في فضائك على CIVORA.'),
('payment.failed', 'email', 'fr', 1, 'Votre paiement {reference} n’a pas abouti', 'Votre paiement {reference} de {amount} a été refusé le {date} à {time} ; rien n’a été débité. Vous pouvez réessayer depuis votre demande dans votre espace CIVORA.'),
('payment.failed', 'email', 'en', 1, 'Your payment {reference} did not go through', 'Your payment {reference} of {amount} was declined on {date} at {time}; nothing was charged. You can try again from your request in your CIVORA space.');

-- Down Migration
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM notifications.message WHERE source = 'payments' OR subject_kind = 'payment') THEN
    RAISE EXCEPTION 'messages about payments exist; going below this migration would lose them' USING ERRCODE = '55000';
  END IF;
END $$;
-- Templates are append-only (even for the owner): the payment keys stay, unused, below this migration.
COMMENT ON TABLE notifications.template IS 'P6-DB9. Message texts by key, channel and language, versioned and append-only. Placeholders: {reference}, {office}, {date}, {time}.';
ALTER TABLE notifications.message DROP CONSTRAINT message_subject_kind_check,
  ADD CONSTRAINT message_subject_kind_check CHECK (subject_kind IN ('case', 'appointment'));
ALTER TABLE notifications.message DROP CONSTRAINT message_source_check,
  ADD CONSTRAINT message_source_check CHECK (source IN ('cases', 'appointments'));
