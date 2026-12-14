import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { CATALOGUES } from './messages';
import { alertOf, alertPaymentOf, alertsOf, FRAUD_RULES, PAYMENTS_KEPT, ruleKey, subjectKey, windowMinutes } from './payment-alerts';
import { INTENT_STATES } from './payments';

/** Phase 8 week 6: the web app's side of payment alerts (P8-SEC4, docs/phase-8/01 §7). PROPOSED thresholds; SIMULATED provider. */

const ALERT = '1f0e0d0c-0b0a-4908-8706-050403020100';
const INTENT = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const CASE = 'cccccccc-dddd-4eee-8fff-000000000000';
const payment = { intentId: INTENT, reference: 'PAY-1A2B-3C4D-5E6F', caseId: CASE, state: 'failed', startedAt: '2026-12-13T09:58:00.000Z' };
const alert = {
  id: ALERT, rule: 'declines-per-institution', subject: 'institution', provider: 'simulated-card',
  window: { start: '2026-12-13T09:00:00.000Z', end: '2026-12-13T10:00:00.000Z' }, observed: 31, threshold: 30, thresholdProposed: true,
  createdAt: '2026-12-13T10:00:01.000Z', payments: [payment],
};

describe('payment alerts in the Workspace (Phase 8 week 6)', () => {
  it('reads an alert and its payments; the subject follows from the rule', () => {
    const a = alertOf(alert);
    assert.ok(a);
    assert.equal(a.rule, 'declines-per-institution');
    assert.equal(a.subject, 'institution');
    assert.deepEqual(a.window, alert.window);
    assert.equal(a.observed, 31);
    assert.equal(a.threshold, 30);
    assert.deepEqual(a.payments, [payment]);
    const p = alertOf({ ...alert, rule: 'attempts-per-person', subject: 'person' });
    assert.equal(p?.subject, 'person');
    assert.equal(windowMinutes(a.window), 60);
    assert.equal(PAYMENTS_KEPT, 50);
  });

  it('shows a threshold as proposed unless the core says it was decided, never the other way round', () => {
    assert.equal(alertOf({ ...alert, thresholdProposed: undefined })?.thresholdProposed, true);
    assert.equal(alertOf({ ...alert, thresholdProposed: 'no' })?.thresholdProposed, true);
    assert.equal(alertOf({ ...alert, thresholdProposed: false })?.thresholdProposed, false);
  });

  it('refuses an alert that is not the expected shape', () => {
    const bad: unknown[] = [
      null, [], 'x', { ...alert, id: 'x' }, { ...alert, rule: 'attempts-per-card' }, { ...alert, provider: 'Simulated Card' },
      // The subject must follow from the rule.
      { ...alert, subject: 'person' }, { ...alert, rule: 'attempts-per-person' }, { ...alert, subject: undefined },
      // A signal is a count above its threshold.
      { ...alert, observed: 30 }, { ...alert, observed: 29 }, { ...alert, threshold: 0 }, { ...alert, observed: 1.5 }, { ...alert, observed: '31' },
      { ...alert, window: null }, { ...alert, window: { start: alert.window.end, end: alert.window.start } }, { ...alert, window: { start: 'x', end: alert.window.end } },
      { ...alert, createdAt: 'yesterday' }, { ...alert, payments: undefined }, { ...alert, payments: {} },
    ];
    for (const b of bad) assert.equal(alertOf(b), null, JSON.stringify(b));
  });

  it('leaves out a payment that is not the expected shape, or whose reference has a card number\'s shape', () => {
    assert.deepEqual(alertPaymentOf(payment), payment);
    for (const b of [
      { ...payment, intentId: 'x' }, { ...payment, caseId: undefined }, { ...payment, reference: 'pay 1' }, { ...payment, reference: '4111111111111111' },
      { ...payment, reference: 'X'.repeat(41) }, { ...payment, state: 'stolen' }, { ...payment, startedAt: '' }, null,
    ]) assert.equal(alertPaymentOf(b), null, JSON.stringify(b));
    const a = alertOf({ ...alert, payments: [payment, { ...payment, reference: '4111111111111111' }, { ...payment, state: 'x' }] });
    assert.equal(a?.payments.length, 1);
  });

  it('reads a list; anything else is no list', () => {
    assert.deepEqual(alertsOf([alert, { ...alert, id: 'x' }])?.map((a) => a.id), [ALERT]);
    assert.deepEqual(alertsOf([]), []);
    for (const b of [null, {}, 'x', { alerts: [alert] }]) assert.equal(alertsOf(b), null);
  });

  it('every rule, subject and payment state has text in the three languages', () => {
    const keys = [
      ...FRAUD_RULES.map(ruleKey), subjectKey('person'), subjectKey('institution'), ...INTENT_STATES.map((s) => `pay.state.${s}`),
      'nav.paymentAlerts', 'payAlerts.title', 'payAlerts.proposed', 'payAlerts.simulated', 'payAlerts.notAllowed',
      // What the provider knows an attempt by (doc 01 §7.3): finance staff send it to the provider's fraud team.
      'payAlerts.payments.col.order', 'payAlerts.howTo.person', 'payAlerts.howTo.institution',
    ];
    for (const lang of ['ar', 'fr', 'en'] as const) for (const k of keys) assert.ok(CATALOGUES[lang][k], `${lang} ${k}`);
  });
});
