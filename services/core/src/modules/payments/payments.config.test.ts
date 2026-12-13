import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { paymentsReturnBase, refundApprovalAbove, refundRetrySeconds } from './payments.module';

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
});
