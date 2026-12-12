import { strict as assert } from 'node:assert';
import { generateKeyPairSync } from 'node:crypto';
import { describe, it } from 'node:test';
import type { JWK } from 'jose';
import { loadConfig, paymentPageOrigins } from './config';
import { coreCall } from './core';
import { CATALOGUES } from './messages';
import { NOTICES } from './notices';
import { casePaymentsOf, EVENT_KINDS, EVENT_SOURCES, eventKey, feeStatusKey, formatMoney, INTENT_STATES, intentOf, intentStateKey, paymentNotice, providerPage, sourceKey } from './payments';
import { type DpopKey, MemorySessionStore } from './session';

/** Phase 8 week 3: the web app's side of paying a case fee (docs/phase-8/01 §3.3). SIMULATED provider only. */

const CASE = '11111111-2222-4333-8444-555555555555';
const INTENT = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const view = {
  caseId: CASE, currency: 'TND', minorUnits: 3, simulated: true,
  fees: [
    { code: 'SYNTHETIC-FEE', label: { en: 'Synthetic fee' }, basis: 'illustrative-synthetic', amount: 2500, status: 'paid', intentId: INTENT, reference: 'PAY-1A2B-3C4D-5E6F', paidAt: '2026-12-01T10:00:00.000Z', canPay: false },
    { code: 'OTHER', label: null, basis: null, amount: 1000, status: 'unpaid', intentId: null, reference: null, paidAt: null, canPay: true },
  ],
  history: [
    { at: '2026-12-01T09:59:00.000Z', intentId: INTENT, reference: 'PAY-1A2B-3C4D-5E6F', feeCode: 'SYNTHETIC-FEE', kind: 'created', state: 'created', source: 'api' },
    { at: '2026-12-01T10:00:00.000Z', intentId: INTENT, reference: 'PAY-1A2B-3C4D-5E6F', feeCode: 'SYNTHETIC-FEE', kind: 'succeeded', state: 'succeeded', source: 'provider' },
  ],
};
const intent = {
  id: INTENT, reference: 'PAY-1A2B-3C4D-5E6F', caseId: CASE, feeCode: 'SYNTHETIC-FEE', fee: { label: { en: 'Synthetic fee' }, basis: 'illustrative-synthetic' },
  amount: 2500, currency: 'TND', minorUnits: 3, state: 'pending', provider: 'simulated-card', simulated: true,
  redirectUrl: 'http://127.0.0.1:4000/sim-psp/pay/sim_123', expiresAt: '2026-12-01T10:15:00.000Z', paidAt: null, version: 2,
  createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-01T10:00:01.000Z',
  events: [
    { seq: 1, at: '2026-12-01T10:00:00.000Z', kind: 'created', source: 'api', state: 'created' },
    { seq: 2, at: '2026-12-01T10:00:01.000Z', kind: 'sent-to-provider', source: 'api', state: 'pending' },
  ],
};

describe('payments in the web app (Phase 8 week 3)', () => {
  it('reads the case payments answer and drops what is not the expected shape', () => {
    const v = casePaymentsOf(view)!;
    assert.equal(v.fees.length, 2);
    assert.deepEqual(v.fees.map((f) => [f.code, f.status, f.canPay]), [['SYNTHETIC-FEE', 'paid', false], ['OTHER', 'unpaid', true]]);
    assert.deepEqual(v.history.map((e) => [e.kind, e.source]), [['created', 'api'], ['succeeded', 'provider']]);
    // A fee or an event the web app does not know is left out, never shown raw.
    const odd = casePaymentsOf({ ...view, fees: [...view.fees, { ...view.fees[0], code: '<script>', status: 'paid' }, { ...view.fees[0], status: 'free' }, { ...view.fees[0], amount: -1 }],
      history: [...view.history, { ...view.history[0], kind: 'teleported' }, { ...view.history[0], reference: 'x' }, { ...view.history[0], source: 'hacker' }] })!;
    assert.equal(odd.fees.length, 2);
    assert.equal(odd.history.length, 3);
    assert.equal(odd.history[2]!.source, null, 'an unknown source is not shown');
    assert.equal(casePaymentsOf({ ...view, caseId: 'x' }), null);
    assert.equal(casePaymentsOf({ ...view, currency: 'tnd' }), null);
    assert.equal(casePaymentsOf({ ...view, minorUnits: 9 }), null);
    assert.equal(casePaymentsOf(null), null);
  });

  it('reads one payment; the applicant sees only the events that concern them', () => {
    const p = intentOf(intent)!;
    assert.equal(p.state, 'pending');
    assert.deepEqual(p.feeLabel, { en: 'Synthetic fee' });
    assert.deepEqual(p.events.map((e) => e.kind), ['created'], 'the hand-over to the provider is not the applicant\'s concern');
    assert.equal(intentOf({ ...intent, state: 'stolen' }), null);
    assert.equal(intentOf({ ...intent, amount: 2.5 }), null, 'amounts are whole minor units');
    assert.equal(intentOf({ ...intent, id: '../x' }), null);
    assert.equal(intentOf({ ...intent, createdAt: 'yesterday' }), null);
  });

  it('follows the provider page only at a configured origin (no open redirect)', () => {
    const allowed = ['http://127.0.0.1:4000', 'https://psp.example'];
    assert.equal(providerPage(intent.redirectUrl, allowed), intent.redirectUrl);
    assert.equal(providerPage('https://psp.example/pay/1?x=1', allowed), 'https://psp.example/pay/1?x=1');
    for (const bad of ['https://evil.example/pay/1', 'https://psp.example.evil.example/pay', 'http://psp.example/pay/1', 'https://user:pw@psp.example/pay',
      'javascript:alert(1)', '//psp.example/pay', '/sim-psp/pay/1', 'https://psp.example:444/pay', null, 42, `https://psp.example/${'x'.repeat(2100)}`]) {
      assert.equal(providerPage(bad, allowed), null, String(bad).slice(0, 60));
    }
    assert.equal(providerPage(intent.redirectUrl, []), null, 'no origin configured: no provider page');
  });

  it('PAYMENT_PAGE_ORIGINS: origins only, https (http for localhost in dev and test)', () => {
    assert.deepEqual(paymentPageOrigins({ CIVORA_ENV: 'test', PAYMENT_PAGE_ORIGINS: 'http://127.0.0.1:4000, https://psp.example' }), ['http://127.0.0.1:4000', 'https://psp.example']);
    assert.deepEqual(paymentPageOrigins({}), []);
    assert.throws(() => paymentPageOrigins({ CIVORA_ENV: 'prod', PAYMENT_PAGE_ORIGINS: 'http://127.0.0.1:4000' }), /https/);
    assert.throws(() => paymentPageOrigins({ CIVORA_ENV: 'test', PAYMENT_PAGE_ORIGINS: 'http://psp.example' }), /https/);
    assert.throws(() => paymentPageOrigins({ CIVORA_ENV: 'test', PAYMENT_PAGE_ORIGINS: 'https://psp.example/pay' }), /origin/);
    assert.throws(() => paymentPageOrigins({ CIVORA_ENV: 'test', PAYMENT_PAGE_ORIGINS: 'not a url' }), /URL/);
  });

  it('a refusal becomes a fixed notice; the core\'s text is never shown', () => {
    assert.equal(paymentNotice(409, { code: 'payment-open', detail: 'x' }), 'paymentOpen');
    assert.equal(paymentNotice(409, { code: 'fee-already-paid' }), 'paymentAlreadyPaid');
    assert.equal(paymentNotice(409, { code: 'payment-under-review' }), 'paymentUnderReview');
    assert.equal(paymentNotice(409, {}), 'paymentConflict');
    assert.equal(paymentNotice(503, {}), 'paymentUnavailable');
    assert.equal(paymentNotice(502, {}), 'paymentUnavailable');
    assert.equal(paymentNotice(429, {}), 'paymentTooMany');
    for (const s of [400, 403, 404, 422]) assert.equal(paymentNotice(s, { code: 'whatever' }), 'paymentRefused');
    for (const n of ['paymentOpen', 'paymentAlreadyPaid', 'paymentUnderReview', 'paymentConflict', 'paymentUnavailable', 'paymentTooMany', 'paymentRefused']) assert.ok(NOTICES[n], n);
  });

  it('every state, event, source and fee status has a text in the three languages', () => {
    const keys = [...INTENT_STATES.map(intentStateKey), ...EVENT_KINDS.map(eventKey), ...EVENT_SOURCES.map(sourceKey),
      ...(['unpaid', 'in-progress', 'declined', 'paid', 'refunded'] as const).map(feeStatusKey), intentStateKey('x'), eventKey('x'), sourceKey(null)];
    for (const lang of ['ar', 'fr', 'en'] as const) for (const k of keys) assert.ok(CATALOGUES[lang][k], `${lang} ${k}`);
  });

  it('amounts in minor units, in the page\'s language', () => {
    assert.match(formatMoney(2500, 'TND', 3, 'en'), /TND\s2\.500/);
    assert.match(formatMoney(2500, 'TND', 3, 'fr'), /2,500/);
    assert.match(formatMoney(0, 'TND', 3, 'ar'), /\S/);
  });

  it('sends the Idempotency-Key with the payment; never a malformed one', async () => {
    const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const dpop: DpopKey = { privateJwk: pair.privateKey.export({ format: 'jwk' }) as JWK, publicJwk: pair.publicKey.export({ format: 'jwk' }) as JWK };
    const pem = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
    const cfg = loadConfig({ CIVORA_ENV: 'test', APP_ORIGIN: 'http://localhost:3100', OIDC_ISSUER: 'http://localhost:8080/realms/civora-citizens', CORE_URL: 'http://127.0.0.1:3000', OIDC_CLIENT_KEY_FILE: '/k' }, () => pem);
    const now = 1_000_000;
    const store = new MemorySessionStore({ idleMs: 600_000, maxMs: 3_600_000, now: () => now });
    const s = store.create('p', { accessToken: 'at', refreshToken: 'rt', idToken: 'it', accessExpiresAt: now + 300_000, refreshExpiresAt: now + 1_800_000 }, dpop);
    const seen: Record<string, string>[] = [];
    const f = (async (_u: string, init: RequestInit) => { seen.push(init.headers as Record<string, string>); return new Response('{}', { status: 201 }); }) as unknown as typeof fetch;
    await coreCall(cfg, store, s, '/v1/payment-intents', { method: 'POST', body: { caseId: CASE, feeCode: 'SYNTHETIC-FEE' }, idempotencyKey: INTENT }, f, now);
    await coreCall(cfg, store, s, '/v1/payment-intents', { method: 'POST', body: {}, idempotencyKey: 'x\r\nInjected: 1' }, f, now);
    assert.equal(seen[0]!['idempotency-key'], INTENT);
    assert.equal(seen[1]!['idempotency-key'], undefined);
  });
});
