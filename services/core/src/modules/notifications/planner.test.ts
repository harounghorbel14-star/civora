import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import type { OutboxEvent } from '../../common/outbox';
import { plan } from './planner';
import { pickLocale, render, Templates, type TemplateRow } from './templates';

const TENANT = '11111111-1111-4111-8111-111111111111';
const PERSON = '22222222-2222-4222-8222-222222222222';
const OFFICE = '33333333-3333-4333-8333-333333333333';
const CASE = '44444444-4444-4444-8444-444444444444';
const at = new Date('2026-12-03T09:00:00Z');
const ev = (source: string, type: string, payload: Record<string, unknown>, id = 7): OutboxEvent =>
  ({ source, id, type, aggregateId: CASE, seq: 2, payload: { tenantId: TENANT, ...payload }, occurredAt: at });
const ALL = { email: true, sms: true, timeZone: 'Africa/Tunis' };
const shape = (ms: ReturnType<typeof plan>) => ms.map((m) => `${m.template_key}/${m.channel}/${m.state}`);

describe('which changes notify whom, and how (P6-F8)', () => {
  it('a case\'s public status: in-app and e-mail, and SMS when the citizen must act or a decision was made', () => {
    const opened = plan(ev('cases', 'case.opened', { publicStatus: 'received', applicantId: PERSON, reference: 'AAAA-BBBB-CCCC' }), ALL);
    assert.deepEqual(shape(opened), ['case.received/in-app/sent', 'case.received/email/pending']);
    assert.equal(opened[0]!.person_id, PERSON);
    assert.equal(opened[0]!.office_id, null);
    assert.deepEqual(opened[0]!.params, { reference: 'AAAA-BBBB-CCCC', at: at.toISOString(), timeZone: 'Africa/Tunis' });
    assert.deepEqual([opened[0]!.source, opened[0]!.source_event_id, opened[0]!.subject_kind, opened[0]!.subject_id], ['cases', 7, 'case', CASE]);
    const asked = plan(ev('cases', 'case.transitioned', { publicStatus: 'information-requested', previousPublicStatus: 'in-analysis', applicantId: PERSON }), ALL);
    assert.deepEqual(shape(asked), ['case.information-requested/in-app/sent', 'case.information-requested/email/pending', 'case.information-requested/sms/pending']);
    const decided = plan(ev('cases', 'case.transitioned', { publicStatus: 'decided', previousPublicStatus: 'in-analysis', applicantId: PERSON }), ALL);
    assert.deepEqual(shape(decided).map((s) => s.split('/')[1]), ['in-app', 'email', 'sms']);
  });

  it('nothing for internal steps: the same public status, an assignment, a document added, attendance', () => {
    assert.deepEqual(plan(ev('cases', 'case.transitioned', { publicStatus: 'decided', previousPublicStatus: 'decided', applicantId: PERSON }), ALL), []);
    assert.deepEqual(plan(ev('cases', 'case.assigned', { applicantId: PERSON }), ALL), []);
    assert.deepEqual(plan(ev('cases', 'case.document-added', { applicantId: PERSON }), ALL), []);
    assert.deepEqual(plan(ev('appointments', 'appointment.attended', { personId: PERSON }), ALL), []);
    assert.deepEqual(plan(ev('cases', 'case.transitioned', { publicStatus: 'unknown-status', applicantId: PERSON }), ALL), []);
    assert.deepEqual(plan(ev('cases', 'case.opened', { publicStatus: 'received' }), ALL), [], 'no applicant: nobody to tell');
    assert.deepEqual(plan(ev('elsewhere', 'case.opened', { publicStatus: 'received', applicantId: PERSON }), ALL), []);
  });

  it('a refused document; a case past its deadline goes to the office (in-app only)', () => {
    assert.deepEqual(shape(plan(ev('cases', 'case.document-refused', { applicantId: PERSON }), ALL)), ['case.document-refused/in-app/sent', 'case.document-refused/email/pending']);
    const late = plan(ev('cases', 'case.sla-escalated', { officeId: OFFICE, dueAt: '2026-12-08T23:00:00.000000Z', reference: 'R', applicantId: PERSON }), ALL);
    assert.deepEqual(shape(late), ['case.overdue/in-app/sent']);
    assert.deepEqual([late[0]!.office_id, late[0]!.person_id, late[0]!.tenant_id], [OFFICE, null, TENANT]);
    assert.equal(late[0]!.params.at, '2026-12-08T22:59:59.999Z', 'the last day of the deadline: due at the end of 8 December, local time');
    assert.deepEqual(plan(ev('cases', 'case.sla-escalated', { officeId: null }), ALL), [], 'no office: nobody to tell');
  });

  it('appointments: SMS only when the office moved or cancelled it', () => {
    const p = { personId: PERSON, reference: 'R', office: { ar: 'م', fr: 'B', en: 'O' }, startsAt: '2026-12-10T08:00:00.000000Z', timeZone: 'Africa/Tunis' };
    assert.deepEqual(shape(plan(ev('appointments', 'appointment.booked', { ...p, actorKind: 'applicant' }), ALL)), ['appointment.booked/in-app/sent', 'appointment.booked/email/pending']);
    assert.equal(plan(ev('appointments', 'appointment.rescheduled', { ...p, actorKind: 'applicant' }), ALL).length, 2);
    assert.deepEqual(shape(plan(ev('appointments', 'appointment.cancelled', { ...p, actorKind: 'staff' }), ALL)).map((s) => s.split('/')[1]), ['in-app', 'email', 'sms']);
    assert.equal(plan(ev('appointments', 'appointment.booked', p), ALL)[0]!.subject_kind, 'appointment');
    // P7-F4: a remote appointment has its own wording; anything else is in person.
    assert.deepEqual(shape(plan(ev('appointments', 'appointment.booked', { ...p, mode: 'remote', actorKind: 'applicant' }), ALL)),
      ['appointment.booked-remote/in-app/sent', 'appointment.booked-remote/email/pending']);
    assert.deepEqual(shape(plan(ev('appointments', 'appointment.cancelled', { ...p, mode: 'remote', actorKind: 'staff' }), ALL)).map((s) => s.split('/')[0]),
      ['appointment.cancelled-remote', 'appointment.cancelled-remote', 'appointment.cancelled-remote']);
    assert.equal(plan(ev('appointments', 'appointment.booked', { ...p, mode: 'video' }), ALL)[0]!.template_key, 'appointment.booked');
  });

  it('Phase 8 week 3: a payment received or declined goes to the payer, in-app and by e-mail (never SMS); other payment changes send nothing', () => {
    const p = { payerId: PERSON, reference: 'PAY-1A2B-3C4D-5E6F', amount: 2500, currency: 'TND', at: '2026-12-03T09:00:00.000000Z', caseId: CASE, feeCode: 'SYNTHETIC-FEE' };
    const ok = plan(ev('payments', 'payment.succeeded', p), ALL);
    assert.deepEqual(shape(ok), ['payment.succeeded/in-app/sent', 'payment.succeeded/email/pending']);
    assert.equal(ok[0]!.subject_kind, 'payment');
    assert.equal(ok[0]!.person_id, PERSON);
    assert.deepEqual(ok[0]!.params, { reference: 'PAY-1A2B-3C4D-5E6F', amount: 2500, currency: 'TND', at: '2026-12-03T09:00:00.000000Z', timeZone: 'Africa/Tunis' });
    assert.deepEqual(shape(plan(ev('payments', 'payment.failed', p), ALL)), ['payment.failed/in-app/sent', 'payment.failed/email/pending']);
    for (const type of ['payment.created', 'payment.sent-to-provider', 'payment.expired', 'payment.cancelled', 'payment.duplicate', 'payment.amount-mismatch']) {
      assert.deepEqual(plan(ev('payments', type, p), ALL), [], type);
    }
    // No payer, or one that is not an id: nothing.
    assert.deepEqual(plan(ev('payments', 'payment.succeeded', { ...p, payerId: 'x' }), ALL), []);
    assert.equal(plan(ev('payments', 'payment.succeeded', { ...p, amount: '2500' }), ALL)[0]!.params.amount, null);
  });

  it('Phase 9 week 2: a claim\'s change goes to the holder (SMS when the fund asks for something, paid or rejected) and to the agent in their own wording (never SMS)', () => {
    const AGENT = '55555555-5555-4555-8555-555555555555';
    const p = { subscriptionId: CASE, fund: 'sim-fund', reference: 'SIM-7Q2K9D4M', status: 'paid', previousStatus: 'approved', statusAt: '2026-12-03T09:00:00+00:00',
      amount: 125000, currency: 'TND', holderId: PERSON, seq: 4 };
    const holder = plan(ev('integrations', 'claim.status-changed', { ...p, recipientId: PERSON, role: 'holder' }), ALL);
    assert.deepEqual(shape(holder), ['claim.paid/in-app/sent', 'claim.paid/email/pending', 'claim.paid/sms/pending']);
    assert.equal(holder[0]!.subject_kind, 'claim');
    assert.equal(holder[0]!.subject_id, CASE);
    assert.equal(holder[0]!.person_id, PERSON);
    assert.deepEqual(holder[0]!.params, { reference: 'SIM-7Q2K9D4M', amount: 125000, currency: 'TND', at: '2026-12-03T09:00:00+00:00', timeZone: 'Africa/Tunis' });
    const agent = plan(ev('integrations', 'claim.status-changed', { ...p, recipientId: AGENT, role: 'agent' }), ALL);
    assert.deepEqual(shape(agent), ['claim.agent-paid/in-app/sent', 'claim.agent-paid/email/pending']);
    assert.equal(agent[0]!.person_id, AGENT);
    for (const [status, sms] of [['under-review', false], ['action-needed', true], ['approved', false], ['rejected', true]] as const) {
      const m = plan(ev('integrations', 'claim.status-changed', { ...p, status, previousStatus: 'received', recipientId: PERSON, role: 'holder' }), ALL);
      assert.equal(m.length, sms ? 3 : 2, status);
      assert.equal(m[0]!.template_key, `claim.${status}`);
    }
    // The action asked for changed: told again. The same status otherwise, a status without wording (received), another
    // event type, no recipient, or an unknown role: nothing.
    assert.equal(plan(ev('integrations', 'claim.status-changed', { ...p, status: 'action-needed', previousStatus: 'action-needed', action: 'contact-fund', recipientId: PERSON, role: 'holder' }), ALL).length, 3);
    assert.deepEqual(plan(ev('integrations', 'claim.status-changed', { ...p, previousStatus: 'paid', recipientId: PERSON, role: 'holder' }), ALL), []);
    assert.deepEqual(plan(ev('integrations', 'claim.status-changed', { ...p, status: 'received', recipientId: PERSON, role: 'holder' }), ALL), []);
    assert.deepEqual(plan(ev('integrations', 'claim.followed', { ...p, recipientId: PERSON, role: 'holder' }), ALL), []);
    assert.deepEqual(plan(ev('integrations', 'claim.status-changed', { ...p, recipientId: 'x', role: 'holder' }), ALL), []);
    assert.deepEqual(plan(ev('integrations', 'claim.status-changed', { ...p, recipientId: PERSON, role: 'office' }), ALL), []);
  });

  it('a channel the cell does not have is recorded as skipped, so the gap shows', () => {
    const m = plan(ev('cases', 'case.transitioned', { publicStatus: 'decided', previousPublicStatus: 'in-analysis', applicantId: PERSON }), { email: false, sms: false, timeZone: 'Africa/Tunis' });
    assert.deepEqual(shape(m), ['case.decided/in-app/sent', 'case.decided/email/skipped', 'case.decided/sms/skipped']);
    assert.equal(m[1]!.last_error, 'no e-mail channel in this cell');
  });
});

describe('templates (P6-DB9)', () => {
  const row = (version: number, body: string, channel: TemplateRow['channel'] = 'in-app', locale: TemplateRow['locale'] = 'fr'): TemplateRow =>
    ({ key: 'appointment.booked', channel, locale, version, subject: channel === 'sms' ? null : 'Rendez-vous {reference}', body });

  it('the latest version of each key, channel and language', () => {
    const t = new Templates([row(1, 'v1'), row(3, 'v3'), row(2, 'v2'), row(1, 'sms', 'sms')]);
    assert.equal(t.latest('appointment.booked', 'in-app', 'fr')!.body, 'v3');
    assert.equal(t.latest('appointment.booked', 'sms', 'fr')!.body, 'sms');
    assert.equal(t.latest('appointment.booked', 'email', 'fr'), null);
    assert.equal(t.latest('appointment.booked', 'in-app', 'ar'), null);
  });

  it('fills the placeholders in the language and the time zone; values are text only', () => {
    const t = row(1, 'Votre rendez-vous {reference} à {office} est le {date} à {time}. {unknown}');
    const params = { reference: 'AB12-CD34-EF56', office: { ar: 'مكتب', fr: 'Bureau nord', en: 'North office' }, at: '2026-12-10T08:30:00Z', timeZone: 'Africa/Tunis' };
    const r = render(t, params, 'fr');
    assert.equal(r.subject, 'Rendez-vous AB12-CD34-EF56');
    assert.match(r.text, /^Votre rendez-vous AB12-CD34-EF56 à Bureau nord est le 10 décembre 2026 à 09:30\. \{unknown\}$/);
    assert.match(render({ ...t, locale: 'en' }, params, 'en').text, /North office .*10 December 2026 .*09:30/);
    assert.ok(render({ ...t, locale: 'ar' }, params, 'ar').text.includes('مكتب'));
    const odd = render(t, { reference: '{date}', office: 'not-an-object', at: 'not-a-date' }, 'fr');
    assert.equal(odd.text, 'Votre rendez-vous {date} à  est le  à . {unknown}', 'a value is never read as a placeholder');
  });

  it('Phase 8 week 4: a refund that succeeded goes to the payer with the refund\'s amount; the institution\'s deliberation sends nothing', () => {
    const p = { payerId: PERSON, reference: 'PAY-1A2B-3C4D-5E6F', amount: 2500, refundAmount: 1000, currency: 'TND',
      at: '2026-12-12T10:00:00.000Z' };
    const r = plan(ev('payments', 'payment.refund-succeeded', p), ALL);
    assert.deepEqual(shape(r), ['payment.refund-succeeded/in-app/sent', 'payment.refund-succeeded/email/pending']);
    assert.equal(r[0]!.params.amount, 1000);
    assert.equal(r[0]!.person_id, PERSON);
    for (const type of ['payment.refund-requested', 'payment.refund-approved', 'payment.refund-rejected', 'payment.refund-sent', 'payment.refund-failed']) {
      assert.deepEqual(plan(ev('payments', type, p), ALL), [], type);
    }
  });

  it('Phase 8 week 3: {amount} is the payment\'s amount in its currency, in the language (TND: three decimals); nothing for a bad amount', () => {
    const t: TemplateRow = { key: 'payment.succeeded', channel: 'in-app', locale: 'fr', version: 1, subject: 'Paiement {reference}', body: 'Montant : {amount}.' };
    assert.match(render(t, { reference: 'PAY-1', amount: 2500, currency: 'TND' }, 'fr').text, /^Montant : 2,500\s?DT\.$|^Montant : 2,500\s?TND\.$/);
    assert.match(render({ ...t, locale: 'en' }, { amount: 2500, currency: 'TND' }, 'en').text, /2\.500/);
    assert.equal(render(t, { amount: 2.5, currency: 'TND' }, 'fr').text, 'Montant : .');
    assert.equal(render(t, { amount: 2500, currency: 'tnd' }, 'fr').text, 'Montant : .');
    assert.equal(render(t, { amount: 2500 }, 'fr').text, 'Montant : .');
  });

  it('the language: ar, fr or en from a tag; Arabic otherwise', () => {
    assert.deepEqual(['fr-TN', 'en', 'EN-gb', 'ar', 'de', null, undefined, ''].map(pickLocale), ['fr', 'en', 'en', 'ar', 'ar', 'ar', 'ar', 'ar']);
  });
});
