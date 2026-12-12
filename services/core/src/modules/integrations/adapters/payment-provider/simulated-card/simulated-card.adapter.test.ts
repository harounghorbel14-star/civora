import { strict as assert } from 'node:assert';
import { randomBytes, randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import { AdapterModeError, assertModeAllowed } from '../../../adapter-registry';
import type { IntegrationCall } from '../../../integration-log';
import { type ContractHarness, paymentProviderContract } from '../payment-provider.contract';
import { PaymentProviderUnavailable } from '../../../ports/payment-provider';
import { SIMULATED_CARD_REGISTRATION, SimulatedCardProvider } from './simulated-card.adapter';
import { SimulatedCardGateway } from './simulated-card-gateway';

/** P8-D2: the SIMULATED card gateway passes the PaymentProvider contract; synthetic data only, no money, no card. */
function harness(log: IntegrationCall[] = []): ContractHarness {
  const secret = randomBytes(32);
  let offset = 0;
  const now = () => new Date(Date.now() + offset);
  const gateway = new SimulatedCardGateway(secret, { pageBase: 'https://sim-psp.example.invalid', clock: now });
  const provider = new SimulatedCardProvider(gateway, secret, (c) => log.push(c));
  return {
    provider,
    pay: async (ref, outcome, faults) => gateway.complete(ref, outcome, faults),
    lastRefundWebhook: async () => gateway.sent[gateway.sent.length - 1]!,
    timeoutNextCreateAfterRecord: () => gateway.failNextCreate('timeout-after-record'),
    sign: (body, at) => gateway.sign(body, at),
    charges: async () => gateway.charges(),
    advance: async (ms) => { offset += ms; },
    now,
  };
}

describe('PaymentProvider contract: SIMULATED card gateway (register F-01, class 3)', () => {
  paymentProviderContract(() => harness());

  it('runs in simulated mode only: sandbox and production are refused while F-01 is NOT STARTED (ADR-028)', () => {
    const h = harness();
    assert.equal(h.provider.mode, 'simulated');
    assert.equal(h.provider.simulated, true);
    assert.throws(() => assertModeAllowed(SIMULATED_CARD_REGISTRATION, 'production', { productionAdaptersFlag: true, agreementRef: 'x', tenantActivationRef: 'y' }), AdapterModeError);
    assert.throws(() => assertModeAllowed(SIMULATED_CARD_REGISTRATION, 'sandbox', { productionAdaptersFlag: false }), AdapterModeError);
  });

  it('a creation that times out before the provider records it leaves nothing; the retry creates the payment', async () => {
    const secret = randomBytes(32);
    const gateway = new SimulatedCardGateway(secret, { pageBase: 'https://sim-psp.example.invalid' });
    const provider = new SimulatedCardProvider(gateway, secret, () => undefined);
    const o = { intentId: randomUUID(), amount: 2500, currency: 'TND', returnUrl: 'https://web.example.invalid/r', merchant: 'M', correlationId: randomUUID(),
      payableUntil: new Date(Date.now() + 1_500_000) };
    gateway.failNextCreate('timeout-before-record');
    await assert.rejects(provider.createPayment(o));
    assert.equal(gateway.settlement(new Date().toISOString().slice(0, 10)).length, 0);
    assert.ok((await provider.createPayment(o)).providerRef);
  });

  it('each call is logged once, with its outcome and without amounts, references or payloads (doc 11 §11.2)', async () => {
    const log: IntegrationCall[] = [];
    const h = harness(log);
    const o = { intentId: randomUUID(), amount: 2500, currency: 'TND', returnUrl: 'https://web.example.invalid/r', merchant: 'M', correlationId: randomUUID(),
      payableUntil: new Date(Date.now() + 1_500_000) };
    h.timeoutNextCreateAfterRecord();
    await assert.rejects(h.provider.createPayment(o));
    const created = await h.provider.createPayment(o);
    await h.provider.paymentStatus(o.intentId, randomUUID());
    await h.provider.cancelPayment(o.intentId, randomUUID());
    assert.deepEqual(log.map((c) => `${c.operation}:${c.outcome}`),
      ['createPayment:unavailable', 'createPayment:ok', 'paymentStatus:ok', 'cancelPayment:ok']);
    const text = JSON.stringify(log);
    for (const secretish of [created.providerRef, o.intentId, '2500']) assert.ok(!text.includes(secretish), `the log holds no ${secretish}`);
    assert.ok(log.every((c) => c.mode === 'simulated' && /SIMULATED/.test(c.legalBasisRef)));
  });

  it('a status check or cancellation that times out is reported as unavailable, and a cancellation that timed out cancelled nothing', async () => {
    const secret = randomBytes(32);
    const gateway = new SimulatedCardGateway(secret, { pageBase: 'https://sim-psp.example.invalid' });
    const provider = new SimulatedCardProvider(gateway, secret, () => undefined);
    const o = { intentId: randomUUID(), amount: 2500, currency: 'TND', returnUrl: 'https://web.example.invalid/r', merchant: 'M', correlationId: randomUUID(),
      payableUntil: new Date(Date.now() + 1_500_000) };
    const created = await provider.createPayment(o);
    gateway.failNextStatus();
    await assert.rejects(provider.paymentStatus(o.intentId, randomUUID()), (e: unknown) => e instanceof PaymentProviderUnavailable);
    gateway.failNextStatus();
    await assert.rejects(provider.cancelPayment(o.intentId, randomUUID()), (e: unknown) => e instanceof PaymentProviderUnavailable);
    assert.equal((await provider.paymentStatus(o.intentId, randomUUID())).state, 'awaiting');
    gateway.complete(created.providerRef, 'approve');
    assert.equal((await provider.paymentStatus(o.intentId, randomUUID())).state, 'charged');
    await assert.rejects(provider.paymentStatus('not-a-uuid', randomUUID()));
  });

  it('refuses a webhook secret shorter than 32 bytes', () => {
    assert.throws(() => new SimulatedCardGateway(randomBytes(16), { pageBase: 'https://x.invalid' }));
    assert.throws(() => new SimulatedCardProvider(new SimulatedCardGateway(randomBytes(32), { pageBase: 'https://x.invalid' }), randomBytes(31), () => undefined));
  });
});
