import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { BadRequestException, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import type { MessagingChannel, OutboundMessage } from '../integrations/public-api';
import { CounterRevocationController, MinorMandateController } from './counter-mandate.controller';
import { CounterRecoveryInvalid } from './counter-recovery';
import { CounterRevocations, type CounterRevocationDeps, type CounterRevocationOutcome, counterRevocationNotice } from './counter-revocation';
import { nationalIdDigest } from './identity-links.controller';
import type { IdentifiedRequest } from './identity.guard';
import { majorityOn, MinorMandates, type MinorMandateDeps, type MinorMandateOutcome, minorDigest, minorMandateNotice, otherHolderNotice, tunisToday } from './minor-mandate';

const KEY = Buffer.alloc(32, 9);
const NOW = new Date('2027-01-11T09:30:00Z');
const OFFICER = { tenantId: '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b', personId: '11111111-2222-4333-8444-555555555555' };
const PARENT = '33333333-4444-4555-8666-777777777777';
const OTHER = '44444444-5555-4666-8777-888888888888';
const MANDATE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const GOOD = {
  email: 'Samia@Example.invalid', documentType: 'cin', documentNumber: '0811 2233', firstName: 'Samia', lastName: 'Ben Ammar',
  basis: 'parental', minorDocumentNumber: 'syn 2016/0042', minorBirthDate: '2016-02-29', linkChecked: true, scopes: ['benefits:read', 'cases:submit'],
};

function messagingInto(sent: OutboundMessage[], failSms = false): MessagingChannel {
  return { registration: {} as never, mode: 'simulated' as never, send: async (m) => { if (failSms && m.to.startsWith('+')) throw new Error('sms down'); sent.push(m); } };
}

function setupMinor(opts: { outcome?: MinorMandateOutcome; others?: string[]; failSms?: boolean; noContact?: boolean } = {}) {
  const calls = { record: [] as Parameters<MinorMandateDeps['record']>[0][], sent: [] as OutboundMessage[], logs: [] as Record<string, unknown>[] };
  const deps: MinorMandateDeps = {
    directory: { findByEmail: async () => ({ id: 'kc-samia', firstName: 'SAMIA', lastName: 'ben-ammar' }) },
    contacts: { contactOf: async (p) => (opts.noContact ? null : p === PARENT ? { email: 'samia@example.invalid', locale: 'fr-TN', phone: '+21600000002' } : { email: 'other@example.invalid', locale: 'ar-TN' }) },
    messaging: messagingInto(calls.sent, opts.failSms), digestKey: KEY, now: () => NOW,
    record: async (a) => {
      calls.record.push(a);
      const outcome = opts.outcome ?? (a.namesMatch ? 'granted' : 'not-matched');
      return outcome === 'granted' ? { outcome, mandateId: MANDATE, agentId: PARENT, otherAgents: opts.others ?? [] } : { outcome, mandateId: null, agentId: null, otherAgents: [] };
    },
    log: (e) => calls.logs.push(e),
  };
  return { svc: new MinorMandates(deps), calls };
}

describe('a parental or guardianship mandate for a minor, at a counter (Phase 9 week 4, P9-SEC1; PROPOSED until Q9-1)', () => {
  it('the majority is the 18th birthday (PROPOSED); 29 February gives 1 March; today is Tunisia\'s date', () => {
    assert.equal(majorityOn('2010-06-15'), '2028-06-15');
    assert.equal(majorityOn('2016-02-29'), '2034-03-01');
    assert.equal(tunisToday(new Date('2027-01-10T23:30:00Z')), '2027-01-11', 'Tunis is an hour ahead of UTC in winter');
  });

  it('names every problem: the parent\'s document, the basis, the minor\'s document and date, the link check, the scopes', () => {
    assert.throws(() => MinorMandates.validate({}, NOW), (e: unknown) => e instanceof CounterRecoveryInvalid
      && ['email', 'basis', 'minorDocumentNumber', 'minorBirthDate', 'linkChecked', 'scopes'].every((k) => e.errors.some((x) => x.startsWith(k))));
    assert.throws(() => MinorMandates.validate({ ...GOOD, basis: 'voluntary' }, NOW), /basis/);
    assert.throws(() => MinorMandates.validate({ ...GOOD, linkChecked: 'yes' }, NOW), /linkChecked/);
    assert.throws(() => MinorMandates.validate({ ...GOOD, minorBirthDate: '2016-02-30' }, NOW), /minorBirthDate/);
    assert.throws(() => MinorMandates.validate({ ...GOOD, minorBirthDate: '2027-02-01' }, NOW), /future/);
    assert.throws(() => MinorMandates.validate({ ...GOOD, minorBirthDate: '2009-01-11' }, NOW), /not a minor/, 'eighteen today: an adult');
    assert.throws(() => MinorMandates.validate({ ...GOOD, scopes: ['mandates:manage'] }, NOW), /scopes\[0\]/);
    const v = MinorMandates.validate({ ...GOOD, minorBirthDate: '2009-01-12' }, NOW);
    assert.equal(v.majorityOn, '2027-01-12', 'eighteen tomorrow: still a minor today');
    const w = MinorMandates.validate(GOOD, NOW);
    assert.deepEqual([w.basis, w.minorDocumentNumber, w.majorityOn, w.documentNumber], ['parental', 'SYN2016/0042', '2034-03-01', '08112233']);
  });

  it('the minor is kept as a keyed digest of the document number (its own label) and the date of majority; the date of birth is not passed on', async () => {
    const { svc, calls } = setupMinor();
    const r = await svc.grant(OFFICER, GOOD, 'corr-1');
    assert.equal(r.outcome, 'granted');
    const a = calls.record[0]!;
    assert.deepEqual(a.minorDigest, minorDigest(KEY, 'SYN2016/0042'));
    assert.notDeepEqual(a.minorDigest, nationalIdDigest(KEY, 'SYN2016/0042'));
    assert.equal(a.majorityOn, '2034-03-01');
    assert.ok(!JSON.stringify({ ...a, minorDigest: undefined, documentDigest: undefined }).includes('2016-02-29'), 'no date of birth');
    assert.deepEqual([a.basis, a.linkChecked, a.namesMatch], ['parental', true, true]);
    assert.deepEqual(r, { outcome: 'granted', mandateId: MANDATE, basis: 'parental', scopes: GOOD.scopes, endsOn: '2034-03-01', parentNotified: { sms: true, email: true }, othersNotified: 0 });
  });

  it('the parent is told by SMS and e-mail in their language; the other holder by e-mail only; nobody is told the minor\'s name or number', async () => {
    const { svc, calls } = setupMinor({ others: [OTHER] });
    const r = await svc.grant(OFFICER, GOOD, 'corr-2');
    assert.equal(r.othersNotified, 1);
    assert.deepEqual(calls.sent.map((m) => [m.to, m.purpose]), [
      ['+21600000002', 'minor-mandate-notice'], ['samia@example.invalid', 'minor-mandate-notice'], ['other@example.invalid', 'minor-mandate-other-holder']]);
    assert.match(calls.sent[1]!.text, /mandat parental/);
    assert.match(calls.sent[1]!.text, /aaaaaaaa/);
    assert.match(calls.sent[2]!.text, /[\u0600-\u06FF]/, 'the other holder reads Arabic');
    for (const m of calls.sent) assert.ok(!/SYN2016|2016|Samia|Ammar/i.test(m.text), m.text);
    const logged = JSON.stringify(calls.logs);
    assert.ok(!/Samia|Ammar|0811|SYN2016|example\.invalid|\+216/i.test(logged), logged);
  });

  it('every notice fits in one long SMS and exists in Arabic, French and English, for both bases', () => {
    for (const lang of ['ar', 'fr', 'en'] as const) for (const basis of ['parental', 'guardianship'] as const) {
      const t = minorMandateNotice(lang, basis, ['benefits:manage', 'cases:manage', 'documents:read', 'appointments:submit', 'payments:read'], NOW, '2034-03-01', MANDATE);
      assert.ok(t.sms.length <= 300, `${lang} ${basis}: ${t.sms.length}`);
      assert.ok(!t.body.includes('{') && !t.sms.includes('{'));
      const o = otherHolderNotice(lang, basis, NOW, '2034-03-01');
      assert.ok(!o.body.includes('{'));
    }
  });

  it('a failed SMS leaves the e-mail; outcomes other than granted tell nobody', async () => {
    const f = setupMinor({ failSms: true });
    assert.deepEqual((await f.svc.grant(OFFICER, GOOD, 'c')).parentNotified, { sms: false, email: true });
    assert.ok(f.calls.logs.some((l) => l.outcome === 'notice-failed' && l.channel === 'sms'));
    for (const outcome of ['not-matched', 'exists', 'limited'] as const) {
      const s = setupMinor({ outcome });
      assert.deepEqual(await s.svc.grant(OFFICER, GOOD, 'c'), { outcome });
      assert.equal(s.calls.sent.length, 0);
    }
  });
});

function setupRevocation(opts: { outcome?: CounterRevocationOutcome; revoked?: string[] } = {}) {
  const calls = { record: [] as Parameters<CounterRevocationDeps['record']>[0][], sent: [] as OutboundMessage[], logs: [] as Record<string, unknown>[] };
  const deps: CounterRevocationDeps = {
    directory: { findByEmail: async () => ({ id: 'kc-hedi', firstName: 'Hédi', lastName: 'Ben Ammar' }) },
    contacts: { contactOf: async () => ({ email: 'hedi@example.invalid', locale: 'ar-TN', phone: '+21600000001' }) },
    messaging: messagingInto(calls.sent), digestKey: KEY, now: () => NOW,
    record: async (a) => {
      calls.record.push(a);
      const outcome = opts.outcome ?? 'revoked';
      return { outcome, revoked: outcome === 'revoked' ? opts.revoked ?? [MANDATE] : [], personId: outcome === 'revoked' ? PARENT : null };
    },
    log: (e) => calls.logs.push(e),
  };
  return { svc: new CounterRevocations(deps), calls };
}
const HEDI = { email: 'hedi@example.invalid', documentType: 'passport', documentNumber: 'X1234567', firstName: 'hedi', lastName: 'BEN AMMAR' };

describe('revocation at a counter (Phase 9 week 4, J3)', () => {
  it('one mandate by its number, or all: never neither, never both', () => {
    assert.throws(() => CounterRevocations.validate(HEDI), /mandateId or all/);
    assert.throws(() => CounterRevocations.validate({ ...HEDI, mandateId: MANDATE, all: true }), /not both/);
    assert.throws(() => CounterRevocations.validate({ ...HEDI, mandateId: 'abc' }), /mandateId/);
    assert.equal(CounterRevocations.validate({ ...HEDI, mandateId: MANDATE.toUpperCase() }).mandateId, MANDATE);
    assert.equal(CounterRevocations.validate({ ...HEDI, all: true }).mandateId, null);
  });

  it('revokes, then tells the principal by SMS and e-mail in their language with the numbers; nothing identifying in the log', async () => {
    const { svc, calls } = setupRevocation({ revoked: [MANDATE, OTHER] });
    const r = await svc.revoke(OFFICER, { ...HEDI, all: true }, 'corr');
    assert.deepEqual(r, { outcome: 'revoked', revoked: [MANDATE, OTHER], principalNotified: { sms: true, email: true } });
    assert.equal(calls.record[0]!.namesMatch, true);
    assert.equal(calls.record[0]!.mandateId, null);
    assert.match(calls.sent[1]!.text, /aaaaaaaa, 44444444/);
    assert.match(calls.sent[0]!.text, /شبّاك/);
    assert.ok(!/hedi|ammar|X1234567|\+216/i.test(JSON.stringify(calls.logs)));
    for (const lang of ['ar', 'fr', 'en'] as const) assert.ok(counterRevocationNotice(lang, [MANDATE, OTHER, PARENT], NOW).sms.length <= 300);
  });

  it('no match, nothing open, or the limit: nobody is told', async () => {
    for (const outcome of ['not-matched', 'nothing-open', 'limited'] as const) {
      const s = setupRevocation({ outcome });
      assert.deepEqual(await s.svc.revoke(OFFICER, { ...HEDI, mandateId: MANDATE }, 'c'), { outcome });
      assert.equal(s.calls.sent.length, 0);
    }
  });
});

describe('the minor-mandate and counter-revocation endpoints', () => {
  const req = (identity: Partial<NonNullable<IdentifiedRequest['identity']>>) =>
    ({ identity: { realm: 'staff', tenantId: OFFICER.tenantId, personId: OFFICER.personId, roles: ['mandate-agent'], ...identity }, headers: {} }) as unknown as IdentifiedRequest;

  it('only staff of an institution with the role mandate-agent; 400 with every problem; 503 when not configured', async () => {
    const m = new MinorMandateController(setupMinor().svc);
    const r = new CounterRevocationController(setupRevocation().svc);
    await assert.rejects(m.grant(req({ realm: 'citizens' }), GOOD), ForbiddenException);
    await assert.rejects(m.grant(req({ roles: ['recovery-agent'] }), GOOD), ForbiddenException);
    await assert.rejects(r.revoke(req({ tenantId: undefined }), { ...HEDI, all: true }), ForbiddenException);
    await assert.rejects(m.grant(req({}), { ...GOOD, linkChecked: false }), BadRequestException);
    await assert.rejects(r.revoke(req({}), HEDI), BadRequestException);
    assert.equal((await m.grant(req({}), GOOD)).outcome, 'granted');
    assert.equal((await r.revoke(req({}), { ...HEDI, all: true })).outcome, 'revoked');
    await assert.rejects(new MinorMandateController(null).grant(req({}), GOOD), ServiceUnavailableException);
    await assert.rejects(new CounterRevocationController(null).revoke(req({}), { ...HEDI, all: true }), ServiceUnavailableException);
  });
});
