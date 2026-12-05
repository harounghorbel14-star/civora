import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import type { MessagingChannel, OutboundMessage } from '../integrations/public-api';
import { CounterRecovery, CounterRecoveryInvalid, type CounterRecoveryDeps, type CounterOutcome, documentDigest, normaliseName } from './counter-recovery';
import { nationalIdDigest } from './identity-links.controller';

const KEY = Buffer.alloc(32, 9);
const AGENT = { tenantId: '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b', personId: '11111111-2222-4333-8444-555555555555' };
const GOOD = { email: ' Amira@Example.invalid ', documentType: 'cin', documentNumber: '9912 3456', firstName: 'Amira', lastName: 'Ben Salah' };

function setup(opts: { account?: { id: string; firstName: string | null; lastName: string | null } | null; outcome?: CounterOutcome; contact?: { email: string; locale: string | null } | null } = {}) {
  const calls = { record: [] as Parameters<CounterRecoveryDeps['record']>[0][], reset: [] as string[], sent: [] as OutboundMessage[], logs: [] as Record<string, unknown>[], looked: [] as string[], unavailable: [] as [string, string][] };
  const messaging = { registration: {} as never, mode: 'simulated' as never, send: async (m: OutboundMessage) => { calls.sent.push(m); } } satisfies MessagingChannel;
  const deps: CounterRecoveryDeps = {
    directory: { findByEmail: async (e) => { calls.looked.push(e); return opts.account === undefined ? { id: 'kc-1', firstName: 'Amira', lastName: 'Ben Salah' } : opts.account; } },
    reset: { reset: async (s) => { calls.reset.push(s); return opts.contact === undefined ? { email: 'amira@example.invalid', locale: 'fr-TN' } : opts.contact; } },
    messaging, digestKey: KEY,
    record: async (a) => { calls.record.push(a); const outcome = opts.outcome ?? (a.namesMatch ? 'recovered' : 'not-matched'); return { outcome, subject: outcome === 'recovered' ? a.subject : null, attempt: 'attempt-1' }; },
    unavailable: async (attempt, agent) => { calls.unavailable.push([attempt, agent]); return true; },
    log: (e) => calls.logs.push(e),
  };
  return { svc: new CounterRecovery(deps), calls };
}

describe('recovery at a counter (R2)', () => {
  it('names every problem with the request, and keeps nothing', () => {
    assert.throws(() => CounterRecovery.validate({}), (e: unknown) => e instanceof CounterRecoveryInvalid && e.errors.length === 4);
    assert.throws(() => CounterRecovery.validate({ ...GOOD, documentNumber: '1234567' }), /8 digits/);
    assert.throws(() => CounterRecovery.validate({ ...GOOD, documentType: 'passport', documentNumber: 'AB1' }), /6 to 12/);
    assert.throws(() => CounterRecovery.validate({ ...GOOD, email: 'not-an-address' }), /email/);
    assert.deepEqual(CounterRecovery.validate(GOOD), { email: 'amira@example.invalid', documentType: 'cin', documentNumber: '99123456', firstName: 'Amira', lastName: 'Ben Salah' });
  });

  it('compares names as a person reads them: case, accents, Arabic diacritics and hyphens ignored; scripts never mixed', () => {
    assert.equal(normaliseName('  BEN-SALAH '), normaliseName('ben salah'));
    assert.equal(normaliseName('Hédi'), normaliseName('HEDI'));
    assert.equal(normaliseName('مُحَمَّد'), normaliseName('محمد'));
    assert.equal(normaliseName('عبـــد الله'), normaliseName('عبد الله'));
    assert.notEqual(normaliseName('Mohamed'), normaliseName('محمد'));
  });

  it('a national ID card is digested like an identity link, so a linked account can be compared; a passport has its own label', () => {
    assert.deepEqual(documentDigest(KEY, 'cin', '99123456'), nationalIdDigest(KEY, '99123456'));
    assert.notDeepEqual(documentDigest(KEY, 'passport', '99123456'), nationalIdDigest(KEY, '99123456'));
  });

  it('a match: the account is reset by subject, a notice in the person\'s language, no number or name in the log', async () => {
    const { svc, calls } = setup();
    assert.deepEqual(await svc.recover(AGENT, GOOD, 'req-1'), { outcome: 'recovered' });
    assert.deepEqual(calls.looked, ['amira@example.invalid']);
    assert.equal(calls.record[0]!.subject, 'kc-1');
    assert.equal(calls.record[0]!.namesMatch, true);
    assert.deepEqual(calls.record[0]!.documentDigest, nationalIdDigest(KEY, '99123456'));
    assert.deepEqual(calls.reset, ['kc-1']);
    assert.equal(calls.sent.length, 1);
    assert.match(calls.sent[0]!.subject ?? '', /récupéré/);
    assert.match(calls.sent[0]!.text, /guichet/);
    const logged = JSON.stringify(calls.logs);
    assert.ok(!/99123456|Amira|Salah|example\.invalid/i.test(logged), logged);
  });

  it('no match, no account, or no names on the profile: nothing reset, the same answer to the agent', async () => {
    for (const account of [{ id: 'kc-1', firstName: 'Amina', lastName: 'Ben Salah' }, null, { id: 'kc-1', firstName: null, lastName: null }]) {
      const { svc, calls } = setup({ account });
      assert.deepEqual(await svc.recover(AGENT, GOOD, 'r'), { outcome: 'not-matched' });
      assert.equal(calls.reset.length, 0);
      assert.equal(calls.sent.length, 0);
      assert.equal(calls.record[0]!.namesMatch, false);
    }
  });

  it('a limit reached is said as such, and nothing is reset', async () => {
    const { svc, calls } = setup({ outcome: 'limited' });
    assert.deepEqual(await svc.recover(AGENT, GOOD, 'r'), { outcome: 'limited' });
    assert.equal(calls.reset.length, 0);
  });

  it('the account cannot be reset: the agent hears no match and the attempt is recorded as not recovered', async () => {
    const { svc, calls } = setup({ contact: null });
    assert.deepEqual(await svc.recover(AGENT, GOOD, 'r'), { outcome: 'not-matched' });
    assert.deepEqual(calls.reset, ['kc-1']);
    assert.deepEqual(calls.unavailable, [['attempt-1', AGENT.personId]]);
    assert.equal(calls.sent.length, 0);
  });

  it('a recovery that goes through leaves the attempt as recorded', async () => {
    const { svc, calls } = setup();
    await svc.recover(AGENT, GOOD, 'r');
    assert.deepEqual(calls.unavailable, []);
  });

  it('a failed notice does not undo the recovery', async () => {
    const { svc, calls } = setup();
    (svc as unknown as { deps: CounterRecoveryDeps }).deps.messaging = { registration: {} as never, mode: 'simulated' as never, send: async () => { throw new Error('relay down'); } };
    assert.deepEqual(await svc.recover(AGENT, GOOD, 'r'), { outcome: 'recovered' });
    assert.ok(calls.logs.some((l) => l.outcome === 'notice-failed'));
  });
});
