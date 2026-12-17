import { strict as assert } from 'node:assert';
import { randomBytes, randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import { AdapterModeError } from '../../../adapter-registry';
import type { IntegrationCall } from '../../../integration-log';
import { ClaimNotFound } from '../../../ports/status-feed';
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
  // Fixed secret, references and clock: the same claims every run, so nothing here rests on chance.
  const FIXED_SECRET = Buffer.alloc(32, 7);
  const FIXED = Array.from({ length: 40 }, (_, i) => `SIM-TEST${String(i).padStart(4, '0')}`);
  const FINAL = ['paid', 'action-needed', 'rejected', 'under-review'];
  const ENDS: Record<string, string[]> = { paid: ['received', 'under-review', 'approved', 'paid'], 'action-needed': ['received', 'under-review', 'action-needed'],
    rejected: ['received', 'under-review', 'rejected'], 'under-review': ['received', 'under-review'] };
  const follow = (f: SimulatedFund, r: string) => f.follow({ fund: SIMULATED_FUND, claimReference: r, holderCheck: f.holderCheck(r), correlationId: randomUUID() });

  it('a handle tells the same story to any fund with the same secret; no step is in the future; several statuses occur', async () => {
    const now = new Date('2026-12-17T12:00:00Z');
    const a = new SimulatedFund(FIXED_SECRET, () => undefined, () => now);
    const b = new SimulatedFund(FIXED_SECRET, () => undefined, () => now);
    const seen = new Set<string>();
    for (const r of FIXED) {
      const x = await follow(a, r);
      assert.deepEqual(await b.status(SIMULATED_FUND, x.handle, randomUUID()), x.state, r);
      assert.ok(x.state.history.length >= 1 && x.state.history[0]!.status === 'received', r);
      for (const s of x.state.history) assert.ok(s.at <= now, `${r}: no step in the future`);
      seen.add(x.state.status);
    }
    assert.ok(seen.size >= 3, `several statuses among 40 claims: ${[...seen].join(', ')}`);
  });

  it('dates count from the day the claim was first followed: steps appear as their dates pass, and every path has ended 90 days on', async () => {
    let now = new Date('2026-12-17T12:00:00Z');
    const f = new SimulatedFund(FIXED_SECRET, () => undefined, () => now);
    const first = await Promise.all(FIXED.map(async (r) => ({ r, ...(await follow(f, r)) })));
    now = new Date(now.getTime() + 90 * 86_400_000);
    let grew = 0;
    for (const { r, handle, state } of first) {
      const later = await f.status(SIMULATED_FUND, handle, randomUUID());
      assert.ok(FINAL.includes(later.status), `${r}: ${later.status}`);
      assert.deepEqual(later.history.map((s) => s.status), ENDS[later.status], `${r}: the whole path`);
      assert.deepEqual(later.history.slice(0, state.history.length), state.history, `${r}: the earlier steps are unchanged`);
      if (later.history.length > state.history.length) grew++;
      now = new Date(now.getTime() + 30 * 86_400_000);
      assert.deepEqual(await f.status(SIMULATED_FUND, handle, randomUUID()), later, `${r}: an ended path stays as it is`);
      now = new Date(now.getTime() - 30 * 86_400_000);
    }
    assert.ok(grew >= 1, 'some claims moved on after they were first followed');
  });

  it('refuses a handle whose day was changed, and one dated after the fund\'s today', async () => {
    let now = new Date('2026-12-17T12:00:00Z');
    const f = new SimulatedFund(FIXED_SECRET, () => undefined, () => now);
    const { handle } = await follow(f, FIXED[0]!);
    const [reference, day, mac] = handle.split('.') as [string, string, string];
    for (const forged of [`${reference}.${(parseInt(day, 36) - 1).toString(36)}.${mac}`, `${reference}.0${day}.${mac}`, `${reference}.${day}.${mac}.x`]) {
      await assert.rejects(f.status(SIMULATED_FUND, forged, randomUUID()), ClaimNotFound, forged);
    }
    now = new Date(now.getTime() - 2 * 86_400_000);
    await assert.rejects(f.status(SIMULATED_FUND, handle, randomUUID()), ClaimNotFound, 'a handle from a later day');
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
