import { strict as assert } from 'node:assert';
import { generateKeyPairSync } from 'node:crypto';
import { describe, it } from 'node:test';
import type { JWK } from 'jose';
import { loadConfig, paymentPageOrigins } from './config';
import { coreCall } from './core';
import { CATALOGUES } from './messages';
import { NOTICES } from './notices';
import {
  casePaymentsOf, EVENT_KINDS, EVENT_SOURCES, eventKey, feeStatusKey, formatMoney, INTENT_STATES, intentOf, intentStateKey, parseAmount, paymentNotice,
  providerPage, receiptNumber, receiptOf, receiptsOf, REFUND_REASONS, REFUND_STATES, refundNotice, refundOf, refundReasonKey, refundStateKey, sourceKey,
} from './payments';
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

/** Phase 8 week 4 (P8-F2, P8-F3): receipts, refunds and a receipt in the wallet, in the web app. SIMULATED provider only. */
const REFUND = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
const RECEIPT = 'cccccccc-dddd-4eee-8fff-000000000000';
const SECOND = 'dddddddd-eeee-4fff-8000-111111111111';
const refund = {
  id: REFUND, reference: 'REF-1A2B-3C4D', intentId: SECOND, amount: 2500, currency: 'TND', reason: 'second-charge', state: 'awaiting-approval',
  needsApproval: true, requestedAt: '2026-12-02T09:00:00.000Z', decidedAt: null, settledAt: null, receiptId: null,
  requestedBy: '99999999-9999-4999-8999-999999999999', decidedBy: null, requestedByMe: false, canDecide: true,
};
const receipt = {
  id: RECEIPT, number: 42, kind: 'payment', intentId: INTENT, intentReference: 'PAY-1A2B-3C4D-5E6F', refundReference: null, refersTo: null,
  caseId: CASE, feeCode: 'SYNTHETIC-FEE', fee: { label: { en: 'Synthetic fee' }, basis: 'illustrative-synthetic' }, amount: 2500, currency: 'TND',
  minorUnits: 3, provider: 'simulated-card', simulated: true, prototype: true, secondCharge: false,
  movedAt: '2026-12-01T10:00:00.000Z', issuedAt: '2026-12-01T10:00:01.000Z',
};

describe('receipts and refunds in the web app (Phase 8 week 4)', () => {
  it('reads every charge of a case with its refunds; staff fields only when sent', () => {
    const body = {
      ...view, refundApprovalAbove: 0,
      fees: [{ ...view.fees[0], refundedAmount: 0, receiptId: RECEIPT }],
      charges: [
        { intentId: INTENT, reference: 'PAY-1A2B-3C4D-5E6F', feeCode: 'SYNTHETIC-FEE', amount: 2500, state: 'succeeded', secondCharge: false, refundedAmount: 0,
          paidAt: '2026-12-01T10:00:00.000Z', receiptId: RECEIPT, refunds: [], refundable: 2500, canRefund: true },
        { intentId: SECOND, reference: 'PAY-9Z8Y-7X6W-5V4U', feeCode: 'SYNTHETIC-FEE', amount: 2500, state: 'refund-pending', secondCharge: true, refundedAmount: 0,
          paidAt: '2026-12-01T10:05:00.000Z', receiptId: null, refunds: [refund, { ...refund, id: 'not-a-uuid' }, { ...refund, state: 'lost' }], refundable: 0, canRefund: true },
        { intentId: 'x', reference: 'PAY-1', feeCode: 'F', amount: -1, state: 'succeeded' },
      ],
    };
    const p = casePaymentsOf(body)!;
    assert.equal(p.refundApprovalAbove, 0);
    assert.equal(p.fees[0]!.receiptId, RECEIPT);
    assert.equal(p.charges.length, 2, 'the malformed charge is dropped');
    assert.equal(p.charges[0]!.canRefund, true);
    assert.equal(p.charges[0]!.refundable, 2500);
    assert.equal(p.charges[1]!.canRefund, false, 'nothing left to refund: no refund form, whatever canRefund says');
    assert.equal(p.charges[1]!.refunds.length, 1, 'refunds not in the expected shape are dropped');
    assert.equal(p.charges[1]!.refunds[0]!.canDecide, true);
    // The applicant's answer: no staff fields; older answers without charges still read.
    const applicant = casePaymentsOf({ ...view, charges: [{ ...body.charges[0], refundable: undefined, canRefund: undefined }] })!;
    assert.equal(applicant.refundApprovalAbove, null);
    assert.equal(applicant.charges[0]!.canRefund, false);
    assert.deepEqual(casePaymentsOf(view)!.charges, []);
  });

  it('a refund needs a known state and reason and a positive amount', () => {
    assert.ok(refundOf(refund));
    assert.equal(refundOf({ ...refund, reason: 'goodwill' }), null);
    assert.equal(refundOf({ ...refund, state: 'done' }), null);
    assert.equal(refundOf({ ...refund, amount: 0 }), null);
    assert.equal(refundOf({ ...refund, amount: 1.5 }), null);
    assert.equal(refundOf({ ...refund, requestedAt: 'yesterday' }), null);
    assert.equal(refundOf({ ...refund, canDecide: 'yes' })!.canDecide, false, 'only a literal true lets a member of staff decide');
  });

  it('one payment: its receipt, what was refunded and the approved refunds', () => {
    const i = intentOf({ ...intent, state: 'partially-refunded', refundedAmount: 1000, receiptId: RECEIPT, secondCharge: false,
      refunds: [{ ...refund, intentId: INTENT, state: 'succeeded', amount: 1000, receiptId: RECEIPT, requestedBy: undefined, canDecide: undefined }],
      events: [...intent.events, { seq: 3, at: '2026-12-02T10:00:00.000Z', kind: 'refund-requested', source: 'staff', state: 'refund-pending' },
        { seq: 4, at: '2026-12-02T10:01:00.000Z', kind: 'refund-succeeded', source: 'provider', state: 'partially-refunded' }] })!;
    assert.equal(i.refundedAmount, 1000);
    assert.equal(i.receiptId, RECEIPT);
    assert.equal(i.refunds.length, 1);
    assert.deepEqual(i.events.map((e) => e.kind), ['created', 'refund-succeeded'], 'not the institution\'s deliberation on the refund');
    assert.equal(intentOf(intent)!.refunds.length, 0);
    assert.equal(intentOf({ ...intent, receiptId: '../x' })!.receiptId, null);
  });

  it('reads a receipt; a refund receipt names its refund; simulated unless the core says otherwise', () => {
    const r = receiptOf(receipt)!;
    assert.equal(r.number, 42);
    assert.equal(receiptNumber(r.number), '000042');
    assert.equal(r.simulated, true);
    assert.equal(receiptOf({ ...receipt, simulated: undefined })!.simulated, true);
    assert.equal(receiptOf({ ...receipt, simulated: false })!.simulated, false);
    assert.equal(receiptOf({ ...receipt, kind: 'refund' }), null, 'a refund receipt without its refund reference');
    const refundReceipt = receiptOf({ ...receipt, kind: 'refund', refundReference: 'REF-1A2B-3C4D', refersTo: RECEIPT })!;
    assert.equal(refundReceipt.refundReference, 'REF-1A2B-3C4D');
    assert.equal(refundReceipt.refersTo, RECEIPT);
    assert.equal(receiptOf({ ...receipt, refundReference: 'REF-1A2B-3C4D' })!.refundReference, null, 'a payment receipt has no refund reference');
    for (const bad of [{ number: 0 }, { number: 1.5 }, { kind: 'invoice' }, { amount: -1 }, { currency: 'tnd' }, { minorUnits: 9 }, { issuedAt: 'x' }, { intentReference: 'p' }, { id: 'x' }]) {
      assert.equal(receiptOf({ ...receipt, ...bad }), null, JSON.stringify(bad));
    }
    assert.deepEqual(receiptsOf([receipt, { ...receipt, id: 'x' }, null]).map((x) => x.id), [RECEIPT]);
    assert.deepEqual(receiptsOf({ items: [receipt] }), []);
  });

  it('an amount typed by staff in minor units, never through floating point', () => {
    assert.equal(parseAmount('2.5', 3), 2500);
    assert.equal(parseAmount('2,500', 3), 2500);
    assert.equal(parseAmount(' 2 ', 3), 2000);
    assert.equal(parseAmount('0.1', 3), 100);
    assert.equal(parseAmount('0.001', 3), 1);
    assert.equal(parseAmount('٢٫٥', 3), 2500, 'Arabic-Indic digits and decimal separator');
    assert.equal(parseAmount('۲.۵۰۰', 3), 2500, 'Eastern Arabic-Indic digits');
    assert.equal(parseAmount('1\u00a0000', 3), 1_000_000, 'a no-break space between digit groups is ignored');
    for (const bad of ['0', '0.000', '-1', '1e3', '1.2345', '2.', '.5', '', 'abc', '1,2,3', '9'.repeat(13), '1'.repeat(41)]) assert.equal(parseAmount(bad, 3), null, bad);
    assert.equal(parseAmount(2500 as unknown, 3), null);
    assert.equal(parseAmount('12', 0), 12);
    assert.equal(parseAmount('1.5', 0), null);
  });

  it('a refused refund becomes a fixed notice; the core\'s text is never shown', () => {
    assert.equal(refundNotice(409, { code: 'refund-open', message: 'x' }), 'refundOpen');
    assert.equal(refundNotice(422, { code: 'refund-above-remaining' }), 'refundAboveRemaining');
    assert.equal(refundNotice(422, { code: 'idempotency-key-reused' }), 'refundConflict');
    assert.equal(refundNotice(409, {}), 'refundConflict');
    assert.equal(refundNotice(403, {}), 'wsRefused');
    assert.equal(refundNotice(404, {}), 'wsNotFound');
    assert.equal(refundNotice(503, {}), 'paymentUnavailable');
    assert.equal(refundNotice(400, { code: 'whatever' }), 'refundRefused');
    for (const n of ['refundOpen', 'refundAboveRemaining', 'refundConflict', 'refundRefused', 'refundAmount', 'refundAwaiting', 'refundSent', 'refundApproved', 'refundRejected', 'wsRefused', 'wsNotFound', 'paymentUnavailable']) assert.ok(NOTICES[n], n);
  });

  it('every refund state and reason, and the receipt texts, in the three languages', () => {
    const keys = [...REFUND_STATES.map(refundStateKey), ...REFUND_REASONS.map(refundReasonKey), 'rcpt.kind.payment', 'rcpt.kind.refund', 'rcpt.prototype', 'rcpt.simulated', 'nav.receipts'];
    for (const lang of ['ar', 'fr', 'en'] as const) for (const k of keys) assert.ok(CATALOGUES[lang][k], `${lang} ${k}`);
  });

  it('WALLET_RECEIPT_ISSUER: an issuer slug, or none', () => {
    const pem = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
    const base = { CIVORA_ENV: 'test', APP_ORIGIN: 'http://localhost:3100', OIDC_ISSUER: 'http://localhost:8080/realms/civora-citizens', CORE_URL: 'http://127.0.0.1:3000', OIDC_CLIENT_KEY_FILE: '/k' };
    assert.equal(loadConfig(base, () => pem).walletReceiptIssuer, null);
    assert.equal(loadConfig({ ...base, WALLET_RECEIPT_ISSUER: 'demo-payments' }, () => pem).walletReceiptIssuer, 'demo-payments');
    assert.throws(() => loadConfig({ ...base, WALLET_RECEIPT_ISSUER: '../x' }, () => pem), /WALLET_RECEIPT_ISSUER/);
  });
});
