import { createHmac, timingSafeEqual } from 'node:crypto';
import { containsCardNumber } from '../../../../../common/card-data';
import { type AdapterMode, type AdapterRegistration, assertModeAllowed } from '../../../adapter-registry';
import type { IntegrationLogger } from '../../../integration-log';
import { type CreatedPayment, type CreatePayment, type PaymentProvider, PaymentProviderUnavailable, type ProviderPaymentStatus, type Refund,
  type SettlementLine, type WebhookEvent, type WebhookKind, WebhookRejected } from '../../../ports/payment-provider';
import { SIM_SIGNATURE_HEADER, type SimulatedCardGateway, type SimulatedWebhook } from './simulated-card-gateway';

/** Register entry F-01 (card payments), class 3 while NOT STARTED: simulated mode only (ADR-028). */
export const SIMULATED_CARD_REGISTRATION: AdapterRegistration = { port: 'PaymentProvider', provider: 'simulated-card', registerEntry: 'F-01', integrationClass: 3 };

/** A webhook older or newer than this is refused (Phase 2 doc 10 §10.3). */
export const WEBHOOK_WINDOW_SECONDS = 300;
const MAX_BODY = 16 * 1024;
const KINDS: readonly WebhookKind[] = ['payment.succeeded', 'payment.failed', 'refund.succeeded', 'refund.failed'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const REF = (p: string) => new RegExp(`^${p}_[A-Za-z0-9_-]{8,64}$`);

/**
 * CIVORA's adapter for the SIMULATED card gateway (P8-D2). It reaches the gateway in process: no network, no provider.
 * The webhook check is the adapter's own, from the shared secret and the raw body, as it will be for a real provider.
 */
export class SimulatedCardProvider implements PaymentProvider {
  readonly id = 'simulated-card';
  readonly mode: AdapterMode;
  readonly simulated = true;
  readonly webhookHeaders: readonly string[] = [SIM_SIGNATURE_HEADER];
  /** The simulated gateway's days are UTC days. */
  readonly settlementTimeZone = 'UTC';

  constructor(
    private readonly gateway: SimulatedCardGateway,
    private readonly secret: Buffer,
    private readonly log: IntegrationLogger,
    private readonly merchantOf: (tenantId: string) => string = (t) => `SIMULATED-MERCHANT-${t.slice(0, 8)}`,
    /**
     * Week 4: where the gateway's refund webhook goes, as a provider sends it after its answer (deliverSimulatedWebhook).
     * Called after the answer, never awaited: the webhook may reach CIVORA before or after the answer is recorded.
     */
    private readonly deliverRefundWebhook?: (w: SimulatedWebhook) => Promise<void>,
  ) {
    if (secret.length < 32) throw new Error('the payment webhook secret must be at least 32 bytes');
    this.mode = assertModeAllowed(SIMULATED_CARD_REGISTRATION, 'simulated', { productionAdaptersFlag: false });
  }

  /** The merchant reference to give createPayment for an institution (simulated: no merchant account exists). */
  merchant(tenantId: string): string {
    return this.merchantOf(tenantId);
  }

  async createPayment(p: CreatePayment): Promise<CreatedPayment> {
    return this.call(p.correlationId, 'createPayment', async () => this.gateway.create(p));
  }

  async paymentStatus(intentId: string, correlationId: string): Promise<ProviderPaymentStatus> {
    if (!UUID.test(intentId)) throw new Error('an intent id is a UUID');
    return this.call(correlationId, 'paymentStatus', async () => this.gateway.status(intentId));
  }

  async cancelPayment(intentId: string, correlationId: string): Promise<ProviderPaymentStatus> {
    if (!UUID.test(intentId)) throw new Error('an intent id is a UUID');
    return this.call(correlationId, 'cancelPayment', async () => this.gateway.cancel(intentId));
  }

  async refund(r: Refund): Promise<{ providerRefundRef: string }> {
    return this.call(r.correlationId, 'refund', async () => {
      const done = this.gateway.refund(r);
      const deliver = this.deliverRefundWebhook;
      if (deliver) setImmediate(() => { void deliver(done.webhook).catch(() => undefined); });
      return { providerRefundRef: done.providerRefundRef };
    });
  }

  async settlement(day: string, merchant: string): Promise<SettlementLine[]> {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('a settlement day is YYYY-MM-DD');
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(merchant)) throw new Error('a merchant reference');
    return this.call(`settlement-${day}`, 'settlement', async () => this.gateway.settlement(day, merchant));
  }

  verifyWebhook(rawBody: Buffer, headers: Record<string, string | undefined>, now: Date): WebhookEvent {
    const sig = /^t=(\d{9,11}),v1=([0-9a-f]{64})$/.exec(headers[SIM_SIGNATURE_HEADER] ?? '');
    if (!sig) throw new WebhookRejected('signature', 'no valid signature header');
    if (rawBody.length > MAX_BODY) throw new WebhookRejected('malformed', 'body too large');
    const t = Number(sig[1]);
    if (Math.abs(now.getTime() / 1000 - t) > WEBHOOK_WINDOW_SECONDS) throw new WebhookRejected('stale', 'signed outside the time window');
    const expected = createHmac('sha256', this.secret).update(`${t}.`).update(rawBody).digest();
    if (!timingSafeEqual(expected, Buffer.from(sig[2]!, 'hex'))) throw new WebhookRejected('signature', 'signature does not match');
    // Signed by the provider, and still never kept if it holds anything shaped like a card number (P8-SEC1).
    const text = rawBody.toString('utf8');
    if (containsCardNumber(text)) throw new WebhookRejected('malformed', 'the body holds what looks like card data; refused and not kept');
    let j: { id?: unknown; type?: unknown; created?: unknown; data?: Record<string, unknown> };
    try { j = JSON.parse(text) as typeof j; } catch { throw new WebhookRejected('malformed', 'not JSON'); }
    const d = j.data ?? {};
    const kind = j.type as WebhookKind;
    const created = typeof j.created === 'string' ? new Date(j.created) : new Date(NaN);
    const refund = d.refund;
    const ok = typeof j.id === 'string' && REF('evt').test(j.id) && KINDS.includes(kind) && !Number.isNaN(created.getTime())
      && typeof d.payment === 'string' && REF('pay').test(d.payment) && typeof d.order === 'string' && UUID.test(d.order)
      && typeof d.amount === 'number' && Number.isSafeInteger(d.amount) && d.amount >= 1 && d.amount <= 10_000_000
      && typeof d.currency === 'string' && /^[A-Z]{3}$/.test(d.currency)
      && (kind.startsWith('refund.') ? typeof refund === 'string' && UUID.test(refund) : refund === undefined);
    if (!ok) throw new WebhookRejected('malformed', 'not a webhook of this provider');
    return { eventId: j.id as string, kind, providerRef: d.payment as string, intentId: d.order as string, amount: d.amount as number,
      currency: d.currency as string, occurredAt: created, ...(typeof refund === 'string' ? { refundId: refund } : {}) };
  }

  private async call<T>(correlationId: string, operation: string, fn: () => Promise<T>): Promise<T> {
    const started = Date.now();
    let outcome: 'ok' | 'rejected' | 'unavailable' = 'ok';
    try {
      return await fn();
    } catch (e) {
      outcome = e instanceof PaymentProviderUnavailable ? 'unavailable' : 'rejected';
      throw e;
    } finally {
      this.log({ correlationId, port: 'PaymentProvider', provider: this.id, mode: this.mode, operation, purpose: 'case fee payment (P8-F1)',
        legalBasisRef: 'SIMULATED: no agreement (register F-01 NOT STARTED)', outcome, latencyMs: Date.now() - started });
    }
  }
}
