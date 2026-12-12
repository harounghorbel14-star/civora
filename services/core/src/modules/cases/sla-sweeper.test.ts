import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import type { Cases } from './cases.service';
import { SlaSweeper } from './sla-sweeper';

/** A sweep that ends when the test says so. */
function slowCases() {
  let finish: (n: number) => void = () => undefined;
  let calls = 0;
  const cases = { escalateDue: () => { calls++; return new Promise<number>((r) => { finish = r; }); } } as unknown as Cases;
  return { cases, finish: (n: number) => finish(n), calls: () => calls };
}

describe('the deadline sweeper', () => {
  it('shutdown waits for a sweep under way (review of PR #35, CR-7)', async () => {
    const c = slowCases();
    const sweeper = new SlaSweeper(c.cases);
    void sweeper.sweep();
    let stopped = false;
    const stopping = sweeper.onApplicationShutdown().then(() => { stopped = true; });
    await new Promise((r) => setImmediate(r));
    assert.equal(stopped, false, 'still sweeping: shutdown must not finish yet');
    c.finish(0);
    await stopping;
    assert.equal(stopped, true);
  });

  it('one sweep at a time; the next one runs once the first has ended, even after a failure', async () => {
    let calls = 0;
    const cases = { escalateDue: async () => { calls++; if (calls === 1) throw new Error('database away'); return 0; } } as unknown as Cases;
    const sweeper = new SlaSweeper(cases);
    const first = sweeper.sweep();
    assert.equal(sweeper.sweep(), first, 'a second call during the first joins it');
    await first;
    await sweeper.sweep();
    assert.equal(calls, 2);
    await sweeper.onApplicationShutdown();
  });

  it('shutdown with nothing under way ends at once', async () => {
    await new SlaSweeper(null).onApplicationShutdown();
  });
});
