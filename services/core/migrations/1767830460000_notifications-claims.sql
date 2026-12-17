-- Up Migration
-- Phase 9, week 2 (P9-F2; docs/phase-9/05 §4): the holder of a followed claim, and the agent who follows it for them,
-- hear when its status or the action the fund asks for changes. SIMULATED fund only (registers S-01 to S-03 NOT STARTED).
-- The relay reads the integrations outbox through the integrations module's public API (ADR-001, ADR-008); a message is
-- about a claim (the followed claim's id). One outbox event per recipient (integrations decides who: the holder, and the
-- agent while their mandate still covers the claim), so a message stays unique by event and channel.
--   - To the holder: in the inbox and by e-mail; also by SMS when the fund needs something from them, when the claim is
--     paid and when it is not accepted (J3: a text message to Hedi). claim.received is never sent (the person has just
--     followed the claim).
--   - To the agent: in the inbox and by e-mail, never by SMS; the text does not name the principal.
--   - Every text says it is a prototype with synthetic data. Texts are drafts for the native-speaker review
--     (docs/phase-9/04 §2), as every other text of the cell.

ALTER TABLE notifications.message DROP CONSTRAINT message_source_check,
  ADD CONSTRAINT message_source_check CHECK (source IN ('cases', 'appointments', 'payments', 'integrations'));
ALTER TABLE notifications.message DROP CONSTRAINT message_subject_kind_check,
  ADD CONSTRAINT message_subject_kind_check CHECK (subject_kind IN ('case', 'appointment', 'payment', 'claim'));

INSERT INTO notifications.template (key, channel, locale, version, subject, body) VALUES
('claim.under-review', 'in-app', 'ar', 1, 'ملفك قيد الدراسة', 'ملفك رقم {reference} قيد الدراسة لدى الصندوق منذ {date}. تابعه في فضائك على CIVORA. (نموذج تجريبي: بيانات وهمية.)'),
('claim.under-review', 'in-app', 'fr', 1, 'Votre dossier est en cours d’examen', 'Votre dossier {reference} est en cours d’examen par la caisse depuis le {date}. Suivez-le dans votre espace CIVORA. (Prototype : données fictives.)'),
('claim.under-review', 'in-app', 'en', 1, 'Your claim is being reviewed', 'Your claim {reference} is being reviewed by the fund since {date}. Follow it in your CIVORA space. (Prototype: synthetic data.)'),
('claim.under-review', 'email', 'ar', 1, 'ملفك قيد الدراسة — {reference}', 'ملفك رقم {reference} قيد الدراسة لدى الصندوق منذ {date}. تابعه في فضائك على CIVORA. (نموذج تجريبي: بيانات وهمية.)'),
('claim.under-review', 'email', 'fr', 1, 'Votre dossier est en cours d’examen — {reference}', 'Votre dossier {reference} est en cours d’examen par la caisse depuis le {date}. Suivez-le dans votre espace CIVORA. (Prototype : données fictives.)'),
('claim.under-review', 'email', 'en', 1, 'Your claim is being reviewed — {reference}', 'Your claim {reference} is being reviewed by the fund since {date}. Follow it in your CIVORA space. (Prototype: synthetic data.)'),
('claim.action-needed', 'in-app', 'ar', 1, 'الصندوق ينتظر منك إجراءً', 'ينتظر الصندوق منك إجراءً بخصوص ملفك رقم {reference} (منذ {date}). اطّلع على ما يجب فعله في فضائك على CIVORA. (نموذج تجريبي: بيانات وهمية.)'),
('claim.action-needed', 'in-app', 'fr', 1, 'La caisse attend une action de votre part', 'La caisse attend une action de votre part pour votre dossier {reference} (depuis le {date}). Voyez quoi faire dans votre espace CIVORA. (Prototype : données fictives.)'),
('claim.action-needed', 'in-app', 'en', 1, 'The fund needs something from you', 'The fund needs something from you for your claim {reference} (since {date}). See what to do in your CIVORA space. (Prototype: synthetic data.)'),
('claim.action-needed', 'email', 'ar', 1, 'الصندوق ينتظر منك إجراءً — {reference}', 'ينتظر الصندوق منك إجراءً بخصوص ملفك رقم {reference} (منذ {date}). اطّلع على ما يجب فعله في فضائك على CIVORA. (نموذج تجريبي: بيانات وهمية.)'),
('claim.action-needed', 'email', 'fr', 1, 'La caisse attend une action de votre part — {reference}', 'La caisse attend une action de votre part pour votre dossier {reference} (depuis le {date}). Voyez quoi faire dans votre espace CIVORA. (Prototype : données fictives.)'),
('claim.action-needed', 'email', 'en', 1, 'The fund needs something from you — {reference}', 'The fund needs something from you for your claim {reference} (since {date}). See what to do in your CIVORA space. (Prototype: synthetic data.)'),
('claim.action-needed', 'sms', 'ar', 1, NULL, 'ينتظر الصندوق منك إجراءً بخصوص ملفك رقم {reference} (منذ {date}). اطّلع على ما يجب فعله في فضائك على CIVORA. (نموذج تجريبي: بيانات وهمية.)'),
('claim.action-needed', 'sms', 'fr', 1, NULL, 'La caisse attend une action de votre part pour votre dossier {reference} (depuis le {date}). Voyez quoi faire dans votre espace CIVORA. (Prototype : données fictives.)'),
('claim.action-needed', 'sms', 'en', 1, NULL, 'The fund needs something from you for your claim {reference} (since {date}). See what to do in your CIVORA space. (Prototype: synthetic data.)'),
('claim.approved', 'in-app', 'ar', 1, 'قُبل ملفك', 'قُبل ملفك رقم {reference} يوم {date}: {amount}. سيتولّى الصندوق الدفع. (نموذج تجريبي: بيانات وهمية.)'),
('claim.approved', 'in-app', 'fr', 1, 'Votre dossier est accepté', 'Votre dossier {reference} a été accepté le {date} : {amount}. La caisse va procéder au paiement. (Prototype : données fictives.)'),
('claim.approved', 'in-app', 'en', 1, 'Your claim was approved', 'Your claim {reference} was approved on {date}: {amount}. The fund will pay it. (Prototype: synthetic data.)'),
('claim.approved', 'email', 'ar', 1, 'قُبل ملفك — {reference}', 'قُبل ملفك رقم {reference} يوم {date}: {amount}. سيتولّى الصندوق الدفع. (نموذج تجريبي: بيانات وهمية.)'),
('claim.approved', 'email', 'fr', 1, 'Votre dossier est accepté — {reference}', 'Votre dossier {reference} a été accepté le {date} : {amount}. La caisse va procéder au paiement. (Prototype : données fictives.)'),
('claim.approved', 'email', 'en', 1, 'Your claim was approved — {reference}', 'Your claim {reference} was approved on {date}: {amount}. The fund will pay it. (Prototype: synthetic data.)'),
('claim.paid', 'in-app', 'ar', 1, 'دُفع مبلغ ملفك', 'دفع الصندوق مبلغ ملفك رقم {reference} يوم {date}: {amount}. (نموذج تجريبي: بيانات وهمية.)'),
('claim.paid', 'in-app', 'fr', 1, 'Votre dossier est payé', 'La caisse a payé votre dossier {reference} le {date} : {amount}. (Prototype : données fictives.)'),
('claim.paid', 'in-app', 'en', 1, 'Your claim was paid', 'The fund paid your claim {reference} on {date}: {amount}. (Prototype: synthetic data.)'),
('claim.paid', 'email', 'ar', 1, 'دُفع مبلغ ملفك — {reference}', 'دفع الصندوق مبلغ ملفك رقم {reference} يوم {date}: {amount}. (نموذج تجريبي: بيانات وهمية.)'),
('claim.paid', 'email', 'fr', 1, 'Votre dossier est payé — {reference}', 'La caisse a payé votre dossier {reference} le {date} : {amount}. (Prototype : données fictives.)'),
('claim.paid', 'email', 'en', 1, 'Your claim was paid — {reference}', 'The fund paid your claim {reference} on {date}: {amount}. (Prototype: synthetic data.)'),
('claim.paid', 'sms', 'ar', 1, NULL, 'دفع الصندوق مبلغ ملفك رقم {reference} يوم {date}: {amount}. (نموذج تجريبي: بيانات وهمية.)'),
('claim.paid', 'sms', 'fr', 1, NULL, 'La caisse a payé votre dossier {reference} le {date} : {amount}. (Prototype : données fictives.)'),
('claim.paid', 'sms', 'en', 1, NULL, 'The fund paid your claim {reference} on {date}: {amount}. (Prototype: synthetic data.)'),
('claim.rejected', 'in-app', 'ar', 1, 'لم يُقبل ملفك', 'لم يقبل الصندوق ملفك رقم {reference} ({date}). اتصل بالصندوق لمعرفة السبب وما يمكنك فعله. (نموذج تجريبي: بيانات وهمية.)'),
('claim.rejected', 'in-app', 'fr', 1, 'Votre dossier n’a pas été accepté', 'La caisse n’a pas accepté votre dossier {reference} ({date}). Contactez la caisse pour en connaître la raison et vos recours. (Prototype : données fictives.)'),
('claim.rejected', 'in-app', 'en', 1, 'Your claim was not accepted', 'The fund did not accept your claim {reference} ({date}). Contact the fund to know why and what you can do. (Prototype: synthetic data.)'),
('claim.rejected', 'email', 'ar', 1, 'لم يُقبل ملفك — {reference}', 'لم يقبل الصندوق ملفك رقم {reference} ({date}). اتصل بالصندوق لمعرفة السبب وما يمكنك فعله. (نموذج تجريبي: بيانات وهمية.)'),
('claim.rejected', 'email', 'fr', 1, 'Votre dossier n’a pas été accepté — {reference}', 'La caisse n’a pas accepté votre dossier {reference} ({date}). Contactez la caisse pour en connaître la raison et vos recours. (Prototype : données fictives.)'),
('claim.rejected', 'email', 'en', 1, 'Your claim was not accepted — {reference}', 'The fund did not accept your claim {reference} ({date}). Contact the fund to know why and what you can do. (Prototype: synthetic data.)'),
('claim.rejected', 'sms', 'ar', 1, NULL, 'لم يقبل الصندوق ملفك رقم {reference} ({date}). اتصل بالصندوق لمعرفة السبب وما يمكنك فعله. (نموذج تجريبي: بيانات وهمية.)'),
('claim.rejected', 'sms', 'fr', 1, NULL, 'La caisse n’a pas accepté votre dossier {reference} ({date}). Contactez la caisse pour en connaître la raison et vos recours. (Prototype : données fictives.)'),
('claim.rejected', 'sms', 'en', 1, NULL, 'The fund did not accept your claim {reference} ({date}). Contact the fund to know why and what you can do. (Prototype: synthetic data.)'),
('claim.agent-under-review', 'in-app', 'ar', 1, 'ملف تتابعه نيابةً عن شخص: قيد الدراسة', 'الملف رقم {reference}، الذي تتابعه نيابةً عن الشخص الذي منحك توكيلًا، قيد الدراسة ({date}). اطّلع عليه في CIVORA عند التصرّف نيابةً عنه. (نموذج تجريبي: بيانات وهمية.)'),
('claim.agent-under-review', 'in-app', 'fr', 1, 'Un dossier que vous suivez pour une autre personne : en cours d’examen', 'Le dossier {reference}, que vous suivez pour la personne qui vous a donné un mandat, est en cours d’examen ({date}). Consultez-le dans CIVORA en agissant pour elle. (Prototype : données fictives.)'),
('claim.agent-under-review', 'in-app', 'en', 1, 'A claim you follow for someone: being reviewed', 'The claim {reference}, which you follow for the person who gave you a mandate, is being reviewed ({date}). See it in CIVORA while acting on their behalf. (Prototype: synthetic data.)'),
('claim.agent-under-review', 'email', 'ar', 1, 'ملف تتابعه نيابةً عن شخص: قيد الدراسة — {reference}', 'الملف رقم {reference}، الذي تتابعه نيابةً عن الشخص الذي منحك توكيلًا، قيد الدراسة ({date}). اطّلع عليه في CIVORA عند التصرّف نيابةً عنه. (نموذج تجريبي: بيانات وهمية.)'),
('claim.agent-under-review', 'email', 'fr', 1, 'Un dossier que vous suivez pour une autre personne : en cours d’examen — {reference}', 'Le dossier {reference}, que vous suivez pour la personne qui vous a donné un mandat, est en cours d’examen ({date}). Consultez-le dans CIVORA en agissant pour elle. (Prototype : données fictives.)'),
('claim.agent-under-review', 'email', 'en', 1, 'A claim you follow for someone: being reviewed — {reference}', 'The claim {reference}, which you follow for the person who gave you a mandate, is being reviewed ({date}). See it in CIVORA while acting on their behalf. (Prototype: synthetic data.)'),
('claim.agent-action-needed', 'in-app', 'ar', 1, 'ملف تتابعه نيابةً عن شخص: ينتظر إجراءً', 'الملف رقم {reference}، الذي تتابعه نيابةً عن الشخص الذي منحك توكيلًا، ينتظر إجراءً ({date}). اطّلع عليه في CIVORA عند التصرّف نيابةً عنه. (نموذج تجريبي: بيانات وهمية.)'),
('claim.agent-action-needed', 'in-app', 'fr', 1, 'Un dossier que vous suivez pour une autre personne : action attendue', 'Le dossier {reference}, que vous suivez pour la personne qui vous a donné un mandat, attend une action ({date}). Consultez-le dans CIVORA en agissant pour elle. (Prototype : données fictives.)'),
('claim.agent-action-needed', 'in-app', 'en', 1, 'A claim you follow for someone: action needed', 'The claim {reference}, which you follow for the person who gave you a mandate, needs an action ({date}). See it in CIVORA while acting on their behalf. (Prototype: synthetic data.)'),
('claim.agent-action-needed', 'email', 'ar', 1, 'ملف تتابعه نيابةً عن شخص: ينتظر إجراءً — {reference}', 'الملف رقم {reference}، الذي تتابعه نيابةً عن الشخص الذي منحك توكيلًا، ينتظر إجراءً ({date}). اطّلع عليه في CIVORA عند التصرّف نيابةً عنه. (نموذج تجريبي: بيانات وهمية.)'),
('claim.agent-action-needed', 'email', 'fr', 1, 'Un dossier que vous suivez pour une autre personne : action attendue — {reference}', 'Le dossier {reference}, que vous suivez pour la personne qui vous a donné un mandat, attend une action ({date}). Consultez-le dans CIVORA en agissant pour elle. (Prototype : données fictives.)'),
('claim.agent-action-needed', 'email', 'en', 1, 'A claim you follow for someone: action needed — {reference}', 'The claim {reference}, which you follow for the person who gave you a mandate, needs an action ({date}). See it in CIVORA while acting on their behalf. (Prototype: synthetic data.)'),
('claim.agent-approved', 'in-app', 'ar', 1, 'ملف تتابعه نيابةً عن شخص: قُبل', 'الملف رقم {reference}، الذي تتابعه نيابةً عن الشخص الذي منحك توكيلًا، قُبل: {amount} ({date}). اطّلع عليه في CIVORA عند التصرّف نيابةً عنه. (نموذج تجريبي: بيانات وهمية.)'),
('claim.agent-approved', 'in-app', 'fr', 1, 'Un dossier que vous suivez pour une autre personne : accepté', 'Le dossier {reference}, que vous suivez pour la personne qui vous a donné un mandat, a été accepté : {amount} ({date}). Consultez-le dans CIVORA en agissant pour elle. (Prototype : données fictives.)'),
('claim.agent-approved', 'in-app', 'en', 1, 'A claim you follow for someone: approved', 'The claim {reference}, which you follow for the person who gave you a mandate, was approved: {amount} ({date}). See it in CIVORA while acting on their behalf. (Prototype: synthetic data.)'),
('claim.agent-approved', 'email', 'ar', 1, 'ملف تتابعه نيابةً عن شخص: قُبل — {reference}', 'الملف رقم {reference}، الذي تتابعه نيابةً عن الشخص الذي منحك توكيلًا، قُبل: {amount} ({date}). اطّلع عليه في CIVORA عند التصرّف نيابةً عنه. (نموذج تجريبي: بيانات وهمية.)'),
('claim.agent-approved', 'email', 'fr', 1, 'Un dossier que vous suivez pour une autre personne : accepté — {reference}', 'Le dossier {reference}, que vous suivez pour la personne qui vous a donné un mandat, a été accepté : {amount} ({date}). Consultez-le dans CIVORA en agissant pour elle. (Prototype : données fictives.)'),
('claim.agent-approved', 'email', 'en', 1, 'A claim you follow for someone: approved — {reference}', 'The claim {reference}, which you follow for the person who gave you a mandate, was approved: {amount} ({date}). See it in CIVORA while acting on their behalf. (Prototype: synthetic data.)'),
('claim.agent-paid', 'in-app', 'ar', 1, 'ملف تتابعه نيابةً عن شخص: دُفع مبلغه', 'الملف رقم {reference}، الذي تتابعه نيابةً عن الشخص الذي منحك توكيلًا، دُفع مبلغه: {amount} ({date}). اطّلع عليه في CIVORA عند التصرّف نيابةً عنه. (نموذج تجريبي: بيانات وهمية.)'),
('claim.agent-paid', 'in-app', 'fr', 1, 'Un dossier que vous suivez pour une autre personne : payé', 'Le dossier {reference}, que vous suivez pour la personne qui vous a donné un mandat, a été payé : {amount} ({date}). Consultez-le dans CIVORA en agissant pour elle. (Prototype : données fictives.)'),
('claim.agent-paid', 'in-app', 'en', 1, 'A claim you follow for someone: paid', 'The claim {reference}, which you follow for the person who gave you a mandate, was paid: {amount} ({date}). See it in CIVORA while acting on their behalf. (Prototype: synthetic data.)'),
('claim.agent-paid', 'email', 'ar', 1, 'ملف تتابعه نيابةً عن شخص: دُفع مبلغه — {reference}', 'الملف رقم {reference}، الذي تتابعه نيابةً عن الشخص الذي منحك توكيلًا، دُفع مبلغه: {amount} ({date}). اطّلع عليه في CIVORA عند التصرّف نيابةً عنه. (نموذج تجريبي: بيانات وهمية.)'),
('claim.agent-paid', 'email', 'fr', 1, 'Un dossier que vous suivez pour une autre personne : payé — {reference}', 'Le dossier {reference}, que vous suivez pour la personne qui vous a donné un mandat, a été payé : {amount} ({date}). Consultez-le dans CIVORA en agissant pour elle. (Prototype : données fictives.)'),
('claim.agent-paid', 'email', 'en', 1, 'A claim you follow for someone: paid — {reference}', 'The claim {reference}, which you follow for the person who gave you a mandate, was paid: {amount} ({date}). See it in CIVORA while acting on their behalf. (Prototype: synthetic data.)'),
('claim.agent-rejected', 'in-app', 'ar', 1, 'ملف تتابعه نيابةً عن شخص: لم يُقبل', 'الملف رقم {reference}، الذي تتابعه نيابةً عن الشخص الذي منحك توكيلًا، لم يُقبل ({date}). اطّلع عليه في CIVORA عند التصرّف نيابةً عنه. (نموذج تجريبي: بيانات وهمية.)'),
('claim.agent-rejected', 'in-app', 'fr', 1, 'Un dossier que vous suivez pour une autre personne : non accepté', 'Le dossier {reference}, que vous suivez pour la personne qui vous a donné un mandat, n’a pas été accepté ({date}). Consultez-le dans CIVORA en agissant pour elle. (Prototype : données fictives.)'),
('claim.agent-rejected', 'in-app', 'en', 1, 'A claim you follow for someone: not accepted', 'The claim {reference}, which you follow for the person who gave you a mandate, was not accepted ({date}). See it in CIVORA while acting on their behalf. (Prototype: synthetic data.)'),
('claim.agent-rejected', 'email', 'ar', 1, 'ملف تتابعه نيابةً عن شخص: لم يُقبل — {reference}', 'الملف رقم {reference}، الذي تتابعه نيابةً عن الشخص الذي منحك توكيلًا، لم يُقبل ({date}). اطّلع عليه في CIVORA عند التصرّف نيابةً عنه. (نموذج تجريبي: بيانات وهمية.)'),
('claim.agent-rejected', 'email', 'fr', 1, 'Un dossier que vous suivez pour une autre personne : non accepté — {reference}', 'Le dossier {reference}, que vous suivez pour la personne qui vous a donné un mandat, n’a pas été accepté ({date}). Consultez-le dans CIVORA en agissant pour elle. (Prototype : données fictives.)'),
('claim.agent-rejected', 'email', 'en', 1, 'A claim you follow for someone: not accepted — {reference}', 'The claim {reference}, which you follow for the person who gave you a mandate, was not accepted ({date}). See it in CIVORA while acting on their behalf. (Prototype: synthetic data.)')
ON CONFLICT DO NOTHING;

-- Down Migration
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM notifications.message WHERE source = 'integrations' OR subject_kind = 'claim') THEN
    RAISE EXCEPTION 'messages about claims exist; going below this migration would lose them' USING ERRCODE = '55000';
  END IF;
END $$;
-- Templates are append-only (even for the owner): the claim keys stay, unused, below this migration.
ALTER TABLE notifications.message DROP CONSTRAINT message_subject_kind_check,
  ADD CONSTRAINT message_subject_kind_check CHECK (subject_kind IN ('case', 'appointment', 'payment'));
ALTER TABLE notifications.message DROP CONSTRAINT message_source_check,
  ADD CONSTRAINT message_source_check CHECK (source IN ('cases', 'appointments', 'payments'));
