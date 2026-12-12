import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { paymentsReturnBase } from './payments.module';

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
});
