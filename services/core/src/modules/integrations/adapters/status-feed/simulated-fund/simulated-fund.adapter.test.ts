import { strict as assert } from 'node:assert';
import { randomBytes, randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import { AdapterModeError } from '../../../adapter-registry';
import type { IntegrationCall } from '../../../integration-log';
import { statusFeedContract } from '../status-feed.contract';
import { SIMULATED_FUND, SimulatedFund, statusFeedMode } from './simulated-fund.adapter';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const reference = () => `SIM-${Array.from(randomBytes(8), (b) => ALPHABET[b % ALPHABET.length]).join('')}`;

describe('StatusFeed contract: SIMULATED fund (P9-D1)', () => {
  statusFeedContract(() => {
    const feed = new SimulatedFund(randomBytes(32), () => undefined);
    return {
      feed, fund: SIMULATED_FUND,
      claim: () => { const r = reference(); return { reference: r, holderCheck: feed.holderCheck(r) }; },
      setState: (r, s) => feed.setClaim(r, s),
      failNext: () => feed.failNext(),
    };
  });
});

describe('SIMULATED fund', () => {
  it('tells the same story for the same reference, and a step appears once its date has passed', async () => {
    const secret = randomBytes(32);
    let now = new Date('2026-12-17T12:00:00Z');
    const a = new SimulatedFund(secret, () => undefined, () => now);
    const b = new SimulatedFund(secret, () => undefined, () => now);
    const seen = new Set<string>();
    for (let i = 0; i < 40; i++) {
      const r = reference();
      const x = await a.follow({ fund: SIMULATED_FUND, claimReference: r, holderCheck: a.holderCheck(r), correlationId: randomUUID() });
      const y = await b.status(SIMULATED_FUND, x.handle, randomUUID());
      assert.deepEqual(y, x.state, 'deterministic');
      for (const s of x.state.history) assert.ok(s.at <= now, 'no step in the future');
      seen.add(x.state.status);
    }
    assert.ok(seen.size >= 3, `several statuses among 40 claims: ${[...seen].join(', ')}`);
    now = new Date(now.getTime() + 90 * 86_400_000);
    const r = reference();
    const later = await a.follow({ fund: SIMULATED_FUND, claimReference: r, holderCheck: a.holderCheck(r), correlationId: randomUUID() });
    assert.ok(['paid', 'action-needed', 'rejected', 'under-review'].includes(later.state.status), 'every path has ended 90 days on');
  });

  it('another secret gives other holder checks', () => {
    const r = reference();
    const checks = new Set(Array.from({ length: 5 }, () => new SimulatedFund(randomBytes(32), () => undefined).holderCheck(r)));
    assert.ok(checks.size >= 4);
  });

  it('logs every call without the reference, the holder check or the handle', async () => {
    const lines: IntegrationCall[] = [];
    const f = new SimulatedFund(randomBytes(32), (c) => lines.push(c));
    const r = reference();
    const { handle } = await f.follow({ fund: SIMULATED_FUND, claimReference: r, holderCheck: f.holderCheck(r), correlationId: 'c-1' });
    await f.follow({ fund: SIMULATED_FUND, claimReference: r, holderCheck: '000000' === f.holderCheck(r) ? '000001' : '000000', correlationId: 'c-2' }).catch(() => undefined);
    f.failNext();
    await f.status(SIMULATED_FUND, handle, 'c-3').catch(() => undefined);
    assert.deepEqual(lines.map((l) => [l.correlationId, l.operation, l.outcome, l.mode, l.port]),
      [['c-1', 'follow', 'ok', 'simulated', 'StatusFeed'], ['c-2', 'follow', 'rejected', 'simulated', 'StatusFeed'], ['c-3', 'status', 'unavailable', 'simulated', 'StatusFeed']]);
    const text = JSON.stringify(lines);
    for (const secret of [r, f.holderCheck(r), handle]) assert.ok(!text.includes(secret));
  });

  it('refuses a short secret', () => {
    assert.throws(() => new SimulatedFund(randomBytes(16), () => undefined), /at least 32 bytes/);
  });
});

describe('status feed mode (registers S-01 to S-03, class 3)', () => {
  it('off by default; simulated in dev, test and staging only; never another mode', () => {
    for (const env of ['dev', 'test', 'staging', 'pilot', 'prod'] as const) {
      for (const v of [undefined, '', 'off']) assert.equal(statusFeedMode(v, env), 'off', `${v} ${env}`);
      for (const mode of ['sandbox', 'production', 'Simulated', ' simulated']) assert.throws(() => statusFeedMode(mode, env), AdapterModeError, `${mode} ${env}`);
    }
    for (const env of ['dev', 'test', 'staging'] as const) assert.equal(statusFeedMode('simulated', env), 'simulated', env);
    for (const env of ['pilot', 'prod'] as const) {
      assert.throws(() => statusFeedMode('simulated', env), (e: unknown) => e instanceof AdapterModeError && /cannot run in (pilot|prod)/.test(e.message), env);
    }
  });
});
