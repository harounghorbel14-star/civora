-- Up Migration
-- Phase 8, week 4 (P8-F3; docs/phase-8/01 §2.6): the payer hears that a refund was made. SIMULATED provider only
-- (founder decision P8-DEC1 (a)): no money moves.
--   - payment.refund-succeeded goes to the payer, in the inbox and by e-mail (never SMS), with the refund's amount. This
--     is also how a second charge of a paid fee is told to the payer: when it is given back.
--   - The institution's deliberation (asked, approved, rejected, sent) and a refund the provider failed send nothing to
--     the payer: they are the institution's to resolve, and the payer is told when the money is given back.
-- Texts are drafts for the native-speaker review (doc phase-6/08 R2), as every other text of the cell.

INSERT INTO notifications.template (key, channel, locale, version, subject, body) VALUES
('payment.refund-succeeded', 'in-app', 'ar', 1, 'أُرجع إليك مبلغ', 'أُرجع إليك مبلغ {amount} من دفعتك رقم {reference} يوم {date} على الساعة {time}. يصل إلى بطاقتك حسب آجال مصرفك.'),
('payment.refund-succeeded', 'in-app', 'fr', 1, 'Un remboursement vous a été fait', 'Un remboursement de {amount} sur votre paiement {reference} a été fait le {date} à {time}. Il arrive sur votre carte selon les délais de votre banque.'),
('payment.refund-succeeded', 'in-app', 'en', 1, 'A refund was made to you', 'A refund of {amount} on your payment {reference} was made on {date} at {time}. It reaches your card as your bank processes it.'),
('payment.refund-succeeded', 'email', 'ar', 1, 'أُرجع إليك مبلغ من دفعتك {reference}', 'أُرجع إليك مبلغ {amount} من دفعتك رقم {reference} يوم {date} على الساعة {time}. يصل إلى بطاقتك حسب آجال مصرفك.'),
('payment.refund-succeeded', 'email', 'fr', 1, 'Remboursement sur votre paiement {reference}', 'Un remboursement de {amount} sur votre paiement {reference} a été fait le {date} à {time}. Il arrive sur votre carte selon les délais de votre banque.'),
('payment.refund-succeeded', 'email', 'en', 1, 'A refund on your payment {reference}', 'A refund of {amount} on your payment {reference} was made on {date} at {time}. It reaches your card as your bank processes it.');

-- Down Migration
-- Templates are append-only (even for the owner): the refund keys stay, unused, below this migration. Messages already
-- sent about refunds are kept: they are valid payment messages of migration 1767052800000.
SELECT 1;
