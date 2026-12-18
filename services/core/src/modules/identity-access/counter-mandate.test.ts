import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { ForbiddenException, BadRequestException, HttpException, ServiceUnavailableException } from '@nestjs/common';
import type { MessagingChannel, OutboundMessage } from '../integrations/public-api';
import { CounterMandateController } from './counter-mandate.controller';
import { CounterMandates, type CounterMandateDeps, type CounterMandateOutcome, counterMandateNotice, scopeLines } from './counter-mandate';
import { CounterRecoveryInvalid } from './counter-recovery';
import { nationalIdDigest } from './identity-links.controller';
import { digest } from './iam.repository';
import type { IdentifiedRequest } from './identity.guard';

const KEY = Buffer.alloc(32, 7);
const NOW = new Date('2027-01-11T09:30:00Z');
const OFFICER = { tenantId: '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b', personId: '11111111-2222-4333-8444-555555555555' };
const PRINCIPAL = '22222222-3333-4444-8555-666666666666';
const GOOD = {
  email: ' Hedi@Example.invalid ', documentType: 'cin', documentNumber: '0712 3456', firstName: 'Hédi', lastName: 'Ben Ammar',
  scopes: ['benefits:read', 'appointments:submit'], expiresAt: '2027-07-11T09:30:00Z', seenAlone: true, readBack: true,
};

function setup(opts: {
  account?: { id: string; firstName: string | null; lastName: string | null } | null; outcome?: CounterMandateOutcome;
  contact?: { email: string; locale: string; phone?: string | null } | null; failSms?: boolean; recordError?: { code: string };
} = {}) {
  const calls = { record: [] as Parameters<CounterMandateDeps['record']>[0][], sent: [] as OutboundMessage[], logs: [] as Record<string, unknown>[], contactOf: [] as string[] };
  const messaging = {
    registration: {} as never, mode: 'simulated' as never,
    send: async (m: OutboundMessage) => { if (opts.failSms && m.to.startsWith('+')) throw new Error('sms down'); calls.sent.push(m); },
  } satisfies MessagingChannel;
  const deps: CounterMandateDeps = {
    directory: { findByEmail: async () => (opts.account === undefined ? { id: 'kc-hedi', firstName: 'HEDI', lastName: 'ben-ammar' } : opts.account) },
    contacts: { contactOf: async (p) => { calls.contactOf.push(p); return opts.contact === undefined ? { email: 'hedi@example.invalid', locale: 'ar', phone: '+21600000001' } : opts.contact; } },
    messaging, digestKey: KEY, now: () => NOW,
    record: async (a) => {
      calls.record.push(a);
      if (opts.recordError) throw Object.assign(new Error('quota'), opts.recordError);
      const outcome = opts.outcome ?? (a.namesMatch ? 'created' : 'not-matched');
      return outcome === 'created' ? { outcome, mandateId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', personId: PRINCIPAL } : { outcome, mandateId: null, personId: null };
    },
    log: (e) => calls.logs.push(e),
  };
  return { svc: new CounterMandates(deps), calls };
}

describe('a mandate set up at a counter (Phase 9 week 3, J3)', () => {
  it('names every problem with the request, including both PROPOSED attestations', () => {
    assert.throws(() => CounterMandates.validate({}, NOW), (e: unknown) => e instanceof CounterRecoveryInvalid
      && e.errors.some((x) => x.startsWith('scopes')) && e.errors.some((x) => x.startsWith('seenAlone')) && e.errors.some((x) => x.startsWith('readBack'))
      && e.errors.some((x) => x.startsWith('email')));
    assert.throws(() => CounterMandates.validate({ ...GOOD, seenAlone: 'yes' }, NOW), /seenAlone/);
    assert.throws(() => CounterMandates.validate({ ...GOOD, readBack: false }, NOW), /readBack/);
    assert.throws(() => CounterMandates.validate({ ...GOOD, scopes: ['identity:manage'] }, NOW), /scopes\[0\]/);
    assert.throws(() => CounterMandates.validate({ ...GOOD, expiresAt: '2028-02-01T00:00:00Z' }, NOW), /366 days/);
    const v = CounterMandates.validate(GOOD, NOW);
    assert.equal(v.email, 'hedi@example.invalid');
    assert.equal(v.documentNumber, '07123456');
    assert.deepEqual(v.validFrom, NOW);
    assert.deepEqual(v.expiresAt, new Date('2027-07-11T09:30:00Z'));
  });

  it('a match: the mandate is created for the account found, the code is returned once and only its digest is stored', async () => {
    const { svc, calls } = setup();
    const r = await svc.create(OFFICER, GOOD, 'req-1');
    assert.equal(r.outcome, 'created');
    assert.match(r.invitationCode ?? '', /^[A-Za-z0-9_-]{43}$/);
    assert.deepEqual(r.scopes, ['benefits:read', 'appointments:submit']);
    assert.equal(r.expiresAt, '2027-07-11T09:30:00.000Z');
    const rec = calls.record[0]!;
    assert.equal(rec.subject, 'kc-hedi');
    assert.equal(rec.namesMatch, true, 'names compared as a person reads them');
    assert.deepEqual(rec.documentDigest, nationalIdDigest(KEY, '07123456'));
    assert.equal(rec.officerPersonId, OFFICER.personId);
    assert.equal(rec.seenAlone && rec.readBack, true);
    assert.deepEqual(digest(rec.code), digest(r.invitationCode!), 'the repository digests the same code');
  });

  it('tells the principal at once by SMS and e-mail in their language; nothing identifying in the log', async () => {
    const { svc, calls } = setup();
    const r = await svc.create(OFFICER, GOOD, 'req-2');
    assert.deepEqual(r.principalNotified, { sms: true, email: true });
    assert.deepEqual(calls.contactOf, [PRINCIPAL]);
    const sms = calls.sent.find((m) => m.to.startsWith('+'))!;
    const mail = calls.sent.find((m) => m.to.includes('@'))!;
    assert.ok(sms.text.length <= 300, `SMS of ${sms.text.length} characters`);
    assert.match(sms.text, /توكيل/);
    assert.match(mail.text, /الاطّلاع: المنح والمستحقات/);
    assert.match(mail.text, /لا تعطِ هذا الرمز/);
    assert.ok(!mail.text.includes(r.invitationCode!), 'the code is never sent by e-mail');
    assert.equal(sms.purpose, 'counter-mandate-notice');
    const logged = JSON.stringify(calls.logs);
    assert.ok(!/07123456|H[ée]di|Ammar|example\.invalid|\+216|kc-hedi/i.test(logged), logged);
    assert.ok(!logged.includes(r.invitationCode!));
  });

  it('every SMS fits in 300 characters in the three languages, and scopes read as words', () => {
    for (const lang of ['ar', 'fr', 'en'] as const) {
      const t = counterMandateNotice(lang, ['cases:manage', 'documents:read', 'appointments:submit', 'payments:read', 'benefits:manage'], NOW, new Date('2027-12-31T00:00:00Z'));
      assert.ok(t.sms.length <= 300, `${lang}: ${t.sms.length}`);
      assert.ok(!/\{|\}/.test(t.body + t.sms + t.subject), `${lang}: a placeholder is left`);
    }
    assert.equal(scopeLines(['benefits:read'], 'fr'), '- consulter: prestations');
    assert.equal(scopeLines(['cases:manage'], 'en'), '- see, submit and manage: cases');
  });

  it('a failed SMS is logged and the e-mail still goes; the mandate stands', async () => {
    const { svc, calls } = setup({ failSms: true, contact: { email: 'hedi@example.invalid', locale: 'fr-TN', phone: '+21600000001' } });
    const r = await svc.create(OFFICER, GOOD, 'req-3');
    assert.equal(r.outcome, 'created');
    assert.deepEqual(r.principalNotified, { sms: false, email: true });
    assert.match(calls.sent[0]!.subject, /mandat/);
    assert.ok(calls.logs.some((l) => l.outcome === 'notice-failed' && l.channel === 'sms'));
  });

  it('no verified number: e-mail only', async () => {
    const { svc, calls } = setup({ contact: { email: 'hedi@example.invalid', locale: 'en', phone: null } });
    assert.deepEqual((await svc.create(OFFICER, GOOD, 'req-4')).principalNotified, { sms: false, email: true });
    assert.equal(calls.sent.length, 1);
  });

  it('no match and no account answer the same; no code, no message', async () => {
    for (const opts of [{ account: null }, { account: { id: 'kc-x', firstName: 'Other', lastName: 'Person' } }, { outcome: 'limited' as const }]) {
      const { svc, calls } = setup(opts);
      const r = await svc.create(OFFICER, GOOD, 'req-5');
      assert.equal(r.invitationCode, undefined);
      assert.equal(r.mandateId, undefined);
      assert.equal(calls.sent.length, 0);
      assert.deepEqual(Object.keys(r), ['outcome']);
    }
  });

  it('the principal\'s daily quota on mandates is a CounterMandateQuota (429 at the API)', async () => {
    const { svc } = setup({ recordError: { code: '53400' } });
    await assert.rejects(svc.create(OFFICER, GOOD, 'req-6'), (e: unknown) => (e as Error).constructor.name === 'CounterMandateQuota');
  });
});

describe('the counter-mandate endpoint', () => {
  const req = (identity: Partial<NonNullable<IdentifiedRequest['identity']>>) =>
    ({ identity: { realm: 'staff', tenantId: OFFICER.tenantId, personId: OFFICER.personId, roles: ['mandate-agent'], ...identity }, headers: {} }) as unknown as IdentifiedRequest;

  it('only staff of an institution with the role mandate-agent', async () => {
    const { svc } = setup();
    const c = new CounterMandateController(svc);
    await assert.rejects(c.create(req({ realm: 'citizens' }), GOOD), ForbiddenException);
    await assert.rejects(c.create(req({ tenantId: undefined }), GOOD), ForbiddenException);
    await assert.rejects(c.create(req({ roles: ['recovery-agent'] }), GOOD), ForbiddenException);
    assert.equal((await c.create(req({}), GOOD)).outcome, 'created');
  });

  it('400 with every problem; 429 on quota; 503 when not configured', async () => {
    const c = new CounterMandateController(setup().svc);
    await assert.rejects(c.create(req({}), { ...GOOD, seenAlone: false }), (e: unknown) => e instanceof BadRequestException);
    const q = new CounterMandateController(setup({ recordError: { code: '53400' } }).svc);
    await assert.rejects(q.create(req({}), GOOD), (e: unknown) => e instanceof HttpException && e.getStatus() === 429);
    await assert.rejects(new CounterMandateController(null).create(req({}), GOOD), ServiceUnavailableException);
  });
});
