import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { AdapterModeError } from './adapter-registry';
import { paymentsMode } from './integrations.module';

describe('card payments mode (register F-01, class 3; decision P8-DEC1 (a))', () => {
  it('off by default; simulated in dev, test and staging only; never another mode (self-review S8-2)', () => {
    for (const env of ['dev', 'test', 'staging', 'pilot', 'prod'] as const) {
      assert.equal(paymentsMode(undefined, env), 'off', env);
      assert.equal(paymentsMode('', env), 'off', env);
      assert.equal(paymentsMode('off', env), 'off', env);
      for (const mode of ['sandbox', 'production', 'Simulated', ' simulated']) assert.throws(() => paymentsMode(mode, env), AdapterModeError, `${mode} ${env}`);
    }
    for (const env of ['dev', 'test', 'staging'] as const) assert.equal(paymentsMode('simulated', env), 'simulated', env);
    // The simulated provider takes no money: in a pilot or production cell it would mark fees paid that nobody paid.
    for (const env of ['pilot', 'prod'] as const) {
      assert.throws(() => paymentsMode('simulated', env), (e: unknown) => e instanceof AdapterModeError && /cannot run in (pilot|prod)/.test(e.message), env);
    }
  });
});
