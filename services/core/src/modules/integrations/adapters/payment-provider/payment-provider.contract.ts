import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';
import { type PaymentProvider, PaymentProviderUnavailable, PaymentRequestRejected, WebhookRejected } from '../../ports/payment-provider';

/**
 * The PaymentProvider contract (docs/phase-8/01 §4, P8-D2): every adapter, in every mode, passes these tests. A harness
 * gives the adapter and drives the provider's side: the citizen on the provider's page, a refund's confirmation, a
 * creation that times out. For the SIMULATED gateway the harness is in process; for a sandbox it drives the sandbox.
 *
 * Cases for the module rather than the adapter (an unknown intent, another amount than the intent's, a webhook delivered
 * twice being recorded once) are in the payments module's tests; here the adapter must report what the provider sent,
 * exactly.
 */
export interface Webhook {
  body: Buffer;
  headers: Record<string, string>;
}

export interface ContractHarness {
  provider: PaymentProvider;
  /** The citizen approves or is declined on the provider's page; the webhook the provider then sends. */
  pay(providerRef: string, outcome: 'approve' | 'decline', faults?: { reportedAmount?: number }): Promise<Webhook>;
  /** The webhook the provider sent for the last refund. */
  lastRefundWebhook(): Promise<Webhook>;
  /** The next creation times out after the provider recorded the payment. */
  timeoutNextCreateAfterRecord(): void;
  /** Re-signs a body as the provider would at a given time (to test the time window and altered bodies). */
  sign(body: Buffer, at: Date): Webhook;
  /** How many times the provider charged each intent. */
  charges(): Promise<Map<string, number>>;
  /** Time passes at the provider (the SIMULATED harness moves the gateway's clock; a sandbox harness waits). */
  advance(ms: number): Promise<void>;
  now(): Date;
}

const TND = 'TND';
const PAGE_MS = 25 * 60_000;
const order = (h: ContractHarness, amount = 2500) => ({ intentId: randomUUID(), amount, currency: TND, returnUrl: 'https://web.example.invalid/payments/return',
  merchant: 'SIMULATED-MERCHANT', correlationId: randomUUID(), payableUntil: new Date(h.now().getTime() + PAGE_MS) });
const rejected = (reason: WebhookRejected['reason']) => (e: unknown) => e instanceof WebhookRejected && e.reason === reason;

export function paymentProviderContract(make: () => ContractHarness): void {
  it('a payment is created, approved on the provider\'s page and reported by a signed webhook with the intent, amount and currency', async () => {
    const h = make();
    const o = order(h);
    const created = await h.provider.createPayment(o);
    assert.ok(created.providerRef && /^https:\/\//.test(created.redirectUrl), 'a reference and the provider\'s page');
    const w = await h.pay(created.providerRef, 'approve');
    const e = h.provider.verifyWebhook(w.body, w.headers, h.now());
    assert.deepEqual({ kind: e.kind, intentId: e.intentId, providerRef: e.providerRef, amount: e.amount, currency: e.currency },
      { kind: 'payment.succeeded', intentId: o.intentId, providerRef: created.providerRef, amount: 2500, currency: TND });
    assert.ok(e.eventId && !Number.isNaN(e.occurredAt.getTime()));
    // The headers it declares are all it needs: the API passes on only those (never names taken from the request).
    const declared = Object.fromEntries(h.provider.webhookHeaders.map((n) => [n, w.headers[n]]));
    assert.ok(h.provider.webhookHeaders.every((n) => n === n.toLowerCase()));
    assert.equal(h.provider.verifyWebhook(w.body, declared, h.now()).eventId, e.eventId);
  });

  it('a declined payment is reported as failed, and nothing is charged', async () => {
    const h = make();
    const o = order(h);
    const created = await h.provider.createPayment(o);
    const e = h.provider.verifyWebhook(...webhookArgs(await h.pay(created.providerRef, 'decline')), h.now());
    assert.equal(e.kind, 'payment.failed');
    assert.equal((await h.charges()).get(o.intentId) ?? 0, 0);
  });

  it('a webhook delivered again carries the same event id, and the payment is charged once', async () => {
    const h = make();
    const o = order(h);
    const created = await h.provider.createPayment(o);
    const first = h.provider.verifyWebhook(...webhookArgs(await h.pay(created.providerRef, 'approve')), h.now());
    const again = h.provider.verifyWebhook(...webhookArgs(await h.pay(created.providerRef, 'approve')), h.now());
    assert.equal(again.eventId, first.eventId);
    assert.equal((await h.charges()).get(o.intentId), 1);
  });

  it('a webhook with a wrong signature, outside the time window, with an altered body, or holding card data is refused', async () => {
    const h = make();
    const created = await h.provider.createPayment(order(h));
    const w = await h.pay(created.providerRef, 'approve');
    const sig = Object.entries(w.headers).find(([k]) => /signature/i.test(k))!;
    assert.throws(() => h.provider.verifyWebhook(w.body, { ...w.headers, [sig[0]]: sig[1].replace(/.$/, (c) => (c === '0' ? '1' : '0')) }, h.now()), rejected('signature'));
    assert.throws(() => h.provider.verifyWebhook(w.body, {}, h.now()), rejected('signature'));
    const altered = Buffer.from(w.body.toString().replace('"amount":2500', '"amount":1'));
    assert.throws(() => h.provider.verifyWebhook(altered, w.headers, h.now()), rejected('signature'), 'the body was changed after signing');
    const old = h.sign(w.body, new Date(h.now().getTime() - 6 * 60_000));
    assert.throws(() => h.provider.verifyWebhook(old.body, old.headers, h.now()), rejected('stale'));
    const future = h.sign(w.body, new Date(h.now().getTime() + 6 * 60_000));
    assert.throws(() => h.provider.verifyWebhook(future.body, future.headers, h.now()), rejected('stale'));
    const card = JSON.parse(w.body.toString()) as { data: Record<string, unknown> };
    card.data.note = '4111 1111 1111 1111';
    const withCard = h.sign(Buffer.from(JSON.stringify(card)), h.now());
    assert.throws(() => h.provider.verifyWebhook(withCard.body, withCard.headers, h.now()), rejected('malformed'), 'P8-SEC1: never kept');
    const notOurs = h.sign(Buffer.from('{"hello":"world"}'), h.now());
    assert.throws(() => h.provider.verifyWebhook(notOurs.body, notOurs.headers, h.now()), rejected('malformed'));
  });

  it('the amount the provider reports is passed on exactly, even when it differs from the intent\'s (the module refuses it, P8-SEC3)', async () => {
    const h = make();
    const created = await h.provider.createPayment(order(h, 2500));
    const e = h.provider.verifyWebhook(...webhookArgs(await h.pay(created.providerRef, 'approve', { reportedAmount: 2400 })), h.now());
    assert.equal(e.amount, 2400);
  });

  it('a creation that times out after the provider recorded it is retried with the same intent: one payment, then a late success', async () => {
    const h = make();
    const o = order(h);
    h.timeoutNextCreateAfterRecord();
    await assert.rejects(h.provider.createPayment(o), (e: unknown) => e instanceof PaymentProviderUnavailable);
    const retried = await h.provider.createPayment(o);
    const again = await h.provider.createPayment(o);
    assert.equal(again.providerRef, retried.providerRef, 'one payment per intent');
    const e = h.provider.verifyWebhook(...webhookArgs(await h.pay(retried.providerRef, 'approve')), h.now());
    assert.equal(e.kind, 'payment.succeeded');
    assert.equal((await h.charges()).get(o.intentId), 1);
  });

  it('a refund is made once per refund id, never above what is left, and confirmed by a signed webhook', async () => {
    const h = make();
    const o = order(h, 2500);
    const created = await h.provider.createPayment(o);
    await h.pay(created.providerRef, 'approve');
    const refundId = randomUUID();
    const r1 = await h.provider.refund({ providerRef: created.providerRef, amount: 1000, currency: TND, refundId, correlationId: randomUUID() });
    const r2 = await h.provider.refund({ providerRef: created.providerRef, amount: 1000, currency: TND, refundId, correlationId: randomUUID() });
    assert.equal(r2.providerRefundRef, r1.providerRefundRef, 'the same refund id is the same refund');
    const e = h.provider.verifyWebhook(...webhookArgs(await h.lastRefundWebhook()), h.now());
    assert.deepEqual({ kind: e.kind, refundId: e.refundId, amount: e.amount, intentId: e.intentId }, { kind: 'refund.succeeded', refundId, amount: 1000, intentId: o.intentId });
    await assert.rejects(h.provider.refund({ providerRef: created.providerRef, amount: 1501, currency: TND, refundId: randomUUID(), correlationId: randomUUID() }),
      (x: unknown) => x instanceof PaymentRequestRejected, 'only 1500 is left');
  });

  it('the day\'s settlement lists each charge and refund once, matching the payments', async () => {
    const h = make();
    const a = order(h, 2500);
    const b = order(h, 1200);
    const c = order(h, 900);
    const pa = await h.provider.createPayment(a);
    const pb = await h.provider.createPayment(b);
    const pc = await h.provider.createPayment(c);
    await h.pay(pa.providerRef, 'approve');
    await h.pay(pb.providerRef, 'approve');
    await h.pay(pc.providerRef, 'decline');
    const refundId = randomUUID();
    await h.provider.refund({ providerRef: pb.providerRef, amount: 200, currency: TND, refundId, correlationId: randomUUID() });
    const today = h.now().toISOString().slice(0, 10);
    const lines = (await h.provider.settlement(today, 'SIMULATED-MERCHANT')).filter((l) => ([a.intentId, b.intentId, c.intentId] as string[]).includes(l.intentId));
    const key = (l: { intentId: string; kind: string; amount: number }) => `${l.intentId}:${l.kind}:${l.amount}`;
    assert.deepEqual(lines.map(key).sort(), [`${a.intentId}:payment:2500`, `${b.intentId}:payment:1200`, `${b.intentId}:refund:200`].sort());
    assert.ok(lines.every((l) => l.currency === TND && l.settledOn === today));
    // Week 5: a merchant's file lists only its own payments.
    assert.deepEqual((await h.provider.settlement(today, 'ANOTHER-MERCHANT')).filter((l) => ([a.intentId, b.intentId] as string[]).includes(l.intentId)), []);
    assert.ok(typeof h.provider.settlementTimeZone === 'string' && h.provider.settlementTimeZone.length > 0, 'the provider names its settlement time zone');
  });

  it('the provider\'s page refuses payment after the time CIVORA gave; nothing is charged, and the payment reads as expired', async () => {
    const h = make();
    const o = order(h);
    const created = await h.provider.createPayment(o);
    await h.advance(PAGE_MS + 60_000);
    await assert.rejects(h.pay(created.providerRef, 'approve'), (e: unknown) => e instanceof PaymentRequestRejected);
    assert.equal((await h.charges()).get(o.intentId) ?? 0, 0);
    assert.deepEqual(await h.provider.paymentStatus(o.intentId, randomUUID()),
      { intentId: o.intentId, providerRef: created.providerRef, state: 'expired', amount: null, currency: null });
    await assert.rejects(h.provider.createPayment({ ...order(h), payableUntil: new Date(h.now().getTime() - 1000) }),
      (e: unknown) => e instanceof PaymentRequestRejected, 'a page that would close before it opens is refused');
  });

  it('the status of an intent\'s payment: none, awaiting, declined, then charged with what was charged', async () => {
    const h = make();
    const o = order(h, 1800);
    const status = async () => h.provider.paymentStatus(o.intentId, randomUUID());
    assert.deepEqual(await status(), { intentId: o.intentId, providerRef: null, state: 'none', amount: null, currency: null });
    const created = await h.provider.createPayment(o);
    assert.equal((await status()).state, 'awaiting');
    await h.pay(created.providerRef, 'decline');
    assert.equal((await status()).state, 'declined');
    await h.pay(created.providerRef, 'approve');
    assert.deepEqual(await status(), { intentId: o.intentId, providerRef: created.providerRef, state: 'charged', amount: 1800, currency: TND });
  });

  it('a cancelled payment can no longer be paid; cancelling a payment already charged leaves it charged and says so', async () => {
    const h = make();
    const a = order(h);
    const pa = await h.provider.createPayment(a);
    assert.equal((await h.provider.cancelPayment(a.intentId, randomUUID())).state, 'cancelled');
    await assert.rejects(h.pay(pa.providerRef, 'approve'), (e: unknown) => e instanceof PaymentRequestRejected);
    assert.equal((await h.charges()).get(a.intentId) ?? 0, 0);
    assert.equal((await h.provider.cancelPayment(a.intentId, randomUUID())).state, 'cancelled', 'cancelling again changes nothing');
    const b = order(h, 2500);
    const pb = await h.provider.createPayment(b);
    await h.pay(pb.providerRef, 'approve');
    assert.deepEqual(await h.provider.cancelPayment(b.intentId, randomUUID()),
      { intentId: b.intentId, providerRef: pb.providerRef, state: 'charged', amount: 2500, currency: TND });
    const none = order(h);
    assert.equal((await h.provider.cancelPayment(none.intentId, randomUUID())).state, 'none');
  });
}

const webhookArgs = (w: Webhook): [Buffer, Record<string, string>] => [w.body, w.headers];
