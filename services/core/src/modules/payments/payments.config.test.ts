import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { fraudCheckSeconds, fraudLimits, paymentsReturnBase, PROPOSED_FRAUD_LIMITS, reconciliationCheckSeconds, reconciliationReadyAfterSeconds,
  refundApprovalAbove, refundRetrySeconds } from './payments.module';
import { addDays, dayEnd, dayIn, settlementDigest, staffActors } from './payments.service';

describe('payments configuration (Phase 8)', () => {
  it('PAYMENTS_RETURN_URL: https; http only to localhost in dev and test', () => {
    assert.equal(paymentsReturnBase(undefined, 'prod'), 'https://app.civora.example.invalid/payments');
    assert.equal(paymentsReturnBase('https://app.example/payments', 'prod'), 'https://app.example/payments');
    assert.equal(paymentsReturnBase('http://localhost:3100/payments', 'test'), 'http://localhost:3100/payments');
    assert.equal(paymentsReturnBase('http://127.0.0.1:3100/payments', 'dev'), 'http://127.0.0.1:3100/payments');
    for (const [v, env] of [['http://localhost:3100/payments', 'pilot'], ['http://localhost:3100/payments', 'prod'], ['http://app.example/payments', 'test'],
      ['http://localhost.evil.example/payments', 'test'], ['ftp://app.example/payments', 'test'], ['https://app.example/ x', 'prod']] as const) {
      assert.throws(() => paymentsReturnBase(v, env), /PAYMENTS_RETURN_URL/, `${v} ${env}`);
    }
  });

  it('week 4: PAYMENTS_REFUND_APPROVAL_ABOVE defaults to 0 (every refund needs a second person; proposed default, Q8-5); whole minor units only', () => {
    assert.equal(refundApprovalAbove(undefined), 0);
    assert.equal(refundApprovalAbove(''), 0);
    assert.equal(refundApprovalAbove('2500'), 2500);
    for (const v of ['-1', '1.5', '1e3', ' 10', 'ten', '123456789']) assert.throws(() => refundApprovalAbove(v), /PAYMENTS_REFUND_APPROVAL_ABOVE/, v);
  });

  it('week 4: PAYMENTS_REFUND_RETRY_SECONDS is 15 to 3600, default 60', () => {
    assert.equal(refundRetrySeconds(undefined), 60);
    assert.equal(refundRetrySeconds('15'), 15);
    for (const v of ['14', '3601', '1.5', 'x']) assert.throws(() => refundRetrySeconds(v), /PAYMENTS_REFUND_RETRY_SECONDS/, v);
  });

  it('week 5: PAYMENTS_RECONCILIATION_CHECK_SECONDS is 0 (off) or 60 to 86400, default 900; READY_AFTER 0 to 172800, default 21600 (proposed)', () => {
    assert.equal(reconciliationCheckSeconds(undefined), 900);
    assert.equal(reconciliationCheckSeconds('0'), 0);
    assert.equal(reconciliationCheckSeconds('60'), 60);
    for (const v of ['59', '86401', '1.5', '-1', 'x']) assert.throws(() => reconciliationCheckSeconds(v), /PAYMENTS_RECONCILIATION_CHECK_SECONDS/, v);
    assert.equal(reconciliationReadyAfterSeconds(undefined), 21_600);
    assert.equal(reconciliationReadyAfterSeconds('0'), 0);
    for (const v of ['-1', '172801', '1.5', 'x']) assert.throws(() => reconciliationReadyAfterSeconds(v), /PAYMENTS_RECONCILIATION_READY_AFTER_SECONDS/, v);
  });

  it('week 5: days at the provider: the day in a time zone, its end there, and the canonical digest of a settlement file', () => {
    const at = new Date('2026-12-12T23:30:00Z');
    assert.equal(dayIn('UTC', at), '2026-12-12');
    assert.equal(dayIn('Africa/Tunis', at), '2026-12-13');
    assert.equal(addDays('2026-12-31', 1), '2027-01-01');
    assert.equal(addDays('2026-03-01', -1), '2026-02-28');
    assert.equal(dayEnd('UTC', '2026-12-12').toISOString(), '2026-12-13T00:00:00.000Z');
    assert.equal(dayEnd('Africa/Tunis', '2026-12-12').toISOString(), '2026-12-12T23:00:00.000Z');
    // A zone that moves its clocks: the day of the change in Paris ends at local midnight all the same.
    assert.equal(dayEnd('Europe/Paris', '2026-03-29').toISOString(), '2026-03-29T22:00:00.000Z');
    assert.equal(dayEnd('Europe/Paris', '2026-10-25').toISOString(), '2026-10-25T23:00:00.000Z');
    const l = { providerRef: 'pay_1', intentId: '00000000-0000-4000-8000-000000000001', kind: 'payment', amount: 2500, currency: 'TND', settledOn: '2026-12-12' };
    assert.match(settlementDigest([l]), /^[0-9a-f]{64}$/);
    assert.equal(settlementDigest([l]), settlementDigest([{ ...l }]));
    assert.notEqual(settlementDigest([l]), settlementDigest([{ ...l, amount: 2501 }]));
    assert.notEqual(settlementDigest([l, l]), settlementDigest([l]));
  });

  it('week 6: the fraud check runs every 300 s by default (0 turns it off in dev and test only), and its window and thresholds are PROPOSED defaults (Q8-8)', () => {
    for (const env of ['dev', 'test', 'staging', 'pilot', 'prod'] as const) {
      assert.equal(fraudCheckSeconds(undefined, env), 300);
      assert.equal(fraudCheckSeconds('', env), 300);
      assert.equal(fraudCheckSeconds('60', env), 60);
      assert.equal(fraudCheckSeconds('3600', env), 3600);
      for (const v of ['59', '3601', '-1', '1.5', 'x']) assert.throws(() => fraudCheckSeconds(v, env), /PAYMENTS_FRAUD_CHECK_SECONDS/, `${env} ${v}`);
    }
    assert.equal(fraudCheckSeconds('0', 'dev'), 0);
    assert.equal(fraudCheckSeconds('0', 'test'), 0);
    for (const env of ['staging', 'pilot', 'prod'] as const) {
      assert.throws(() => fraudCheckSeconds('0', env), new RegExp(`PAYMENTS_FRAUD_CHECK_SECONDS=0 \\(off\\) is for dev and test only \\(here ${env}\\)`), env);
    }
    assert.deepEqual(fraudLimits({}), { window: 3600, 'attempts-per-person': 10, 'declines-per-person': 5, 'attempts-per-institution': 300,
      'declines-per-institution': 30 });
    assert.deepEqual(fraudLimits({}), { ...PROPOSED_FRAUD_LIMITS });
    assert.ok(Object.isFrozen(PROPOSED_FRAUD_LIMITS));
    assert.deepEqual(fraudLimits({ PAYMENTS_FRAUD_WINDOW_SECONDS: '900', PAYMENTS_FRAUD_MAX_ATTEMPTS_PER_PERSON: '4', PAYMENTS_FRAUD_MAX_DECLINES_PER_PERSON: '',
      PAYMENTS_FRAUD_MAX_ATTEMPTS_PER_INSTITUTION: '100000', PAYMENTS_FRAUD_MAX_DECLINES_PER_INSTITUTION: '1' }),
    { window: 900, 'attempts-per-person': 4, 'declines-per-person': 5, 'attempts-per-institution': 100_000, 'declines-per-institution': 1 });
    for (const [name, v] of [['PAYMENTS_FRAUD_WINDOW_SECONDS', '299'], ['PAYMENTS_FRAUD_WINDOW_SECONDS', '86401'], ['PAYMENTS_FRAUD_MAX_ATTEMPTS_PER_PERSON', '0'],
      ['PAYMENTS_FRAUD_MAX_DECLINES_PER_PERSON', '100001'], ['PAYMENTS_FRAUD_MAX_ATTEMPTS_PER_INSTITUTION', '1.5'],
      ['PAYMENTS_FRAUD_MAX_DECLINES_PER_INSTITUTION', '-3'], ['PAYMENTS_FRAUD_MAX_ATTEMPTS_PER_PERSON', 'ten']] as const) {
      assert.throws(() => fraudLimits({ [name]: v }), new RegExp(name), `${name}=${v}`);
    }
  });

  it('week 5: the finance realm role is an actor of its own; it adds no case role', () => {
    assert.deepEqual(staffActors(['finance']), ['finance']);
    assert.deepEqual(staffActors(['case-handler', 'finance']), ['officer', 'finance']);
    assert.deepEqual(staffActors(['supervisor']), ['supervisor']);
    assert.deepEqual(staffActors(['tenant-admin']), []);
  });
});
