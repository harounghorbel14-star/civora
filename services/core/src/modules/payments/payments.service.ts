import { createHash, randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { feeOf, type Label, type LoadedPack } from '@civora/country-packs';
import type { CaseReferences } from '../cases/public-api';
import { type PaymentProvider, PaymentProviderUnavailable, type ProviderPaymentStatus, PaymentRequestRejected, WebhookRejected } from '../integrations/public-api';
import { webhookMetrics, type WebhookRejection } from './payments.metrics';
import { type Caller, type CheckOutcome, type IntentEventRow, type IntentRow, type NewIntent, PaymentsError, type PaymentsRepository,
  type WebhookOutcome } from './payments.repository';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FEE_CODE = /^[A-Z][A-Z0-9-]{1,31}$/;
/**
 * How long an intent stays open. The provider's page refuses payment after the same time (`payableUntil`); before a new
 * attempt replaces it, the provider is asked what became of it all the same (docs/phase-8/01 §2.3).
 */
export const INTENT_TTL_SECONDS = 1800;
/** How many earlier attempts are settled with the provider before a start gives up (another request kept racing it). */
const SETTLE_ROUNDS = 2;

const invalid = (m: string): never => { throw new PaymentsError('invalid', m); };

/** The digest of what an Idempotency-Key was first used for: the case and the fee (the only inputs). */
export function requestDigest(caseId: string, feeCode: string): string {
  return createHash('sha256').update(`${caseId}\n${feeCode}`).digest('hex');
}

export interface StartInput { caseId?: unknown; feeCode?: unknown }

/** What the API answers about an intent. The redirect is given only while the payment is open at the provider. */
export interface IntentView {
  id: string; reference: string; caseId: string; feeCode: string;
  fee: { label: Label; basis: string } | null;
  amount: number; currency: string; minorUnits: number; state: string;
  provider: string; simulated: boolean; redirectUrl: string | null; expiresAt: string; paidAt: string | null; version: number;
  createdAt: string; updatedAt: string;
  events?: { seq: number; at: string; kind: string; source: string; state: string }[];
}

/** What the webhook endpoint answers the provider. */
export type WebhookAnswer = { accepted: true; outcome: WebhookOutcome } | { accepted: false; reason: WebhookRejection };

/**
 * Payments (Phase 8 weeks 1 and 2: P8-F1, P8-API1, P8-API2, P8-A3, P8-AC1; docs/phase-8/01). A citizen pays a fee of their own open case on
 * the provider's page; CIVORA keeps the intent. The amount comes from the case type's fee in the country pack, never
 * from the client (P8-SEC3). The Idempotency-Key and "one open attempt, at most one success per fee" are kept by the
 * database (migration 1766707200000). The provider is SIMULATED only (founder decision P8-DEC1 (a)).
 */
export class Payments {
  private readonly log = new Logger('Payments');

  constructor(
    private readonly repo: PaymentsRepository,
    private readonly pack: LoadedPack,
    private readonly provider: PaymentProvider,
    private readonly cases: () => CaseReferences | null,
    private readonly returnBase: string,
  ) {}

  private view(i: IntentRow, events?: IntentEventRow[]): IntentView {
    const ct = this.pack.caseTypes[i.caseType];
    const fee = ct && ct.version === i.caseTypeVersion ? feeOf(ct, i.feeCode) : null;
    return {
      id: i.id, reference: i.reference, caseId: i.caseId, feeCode: i.feeCode,
      fee: fee ? { label: fee.label, basis: fee.basis } : null,
      amount: Number(i.amount), currency: i.currency, minorUnits: this.pack.pack.currency.minorUnits, state: i.state,
      provider: i.provider, simulated: i.mode === 'simulated',
      redirectUrl: i.state === 'pending' && i.expiresAt.getTime() > Date.now() ? i.redirectUrl : null,
      expiresAt: i.expiresAt.toISOString(), paidAt: i.paidAt ? i.paidAt.toISOString() : null, version: i.version, createdAt: i.createdAt.toISOString(), updatedAt: i.updatedAt.toISOString(),
      ...(events ? { events: events.map((e) => ({ seq: e.seq, at: e.at.toISOString(), kind: e.kind, source: e.source, state: e.state })) } : {}),
    };
  }

  /**
   * P8-API1. Starts (or, with the same Idempotency-Key and request, finds) the payment of a fee of the caller's open
   * case, and sends it to the provider. `created` is false when the key was seen before.
   */
  async start(caller: Caller, idempotencyKey: unknown, body: StartInput): Promise<{ created: boolean; intent: IntentView }> {
    if (caller.tenantId) throw new PaymentsError('forbidden', 'a fee is paid by a citizen for their own case');
    if (typeof idempotencyKey !== 'string' || !UUID.test(idempotencyKey)) invalid('the Idempotency-Key header is required: a UUID');
    const key = (idempotencyKey as string).toLowerCase();
    if (typeof body.caseId !== 'string' || !UUID.test(body.caseId)) invalid('caseId: a case id');
    const caseId = (body.caseId as string).toLowerCase();
    const { feeCode } = body;
    if (typeof feeCode !== 'string' || !FEE_CODE.test(feeCode)) invalid('feeCode: the code of one of the case type\'s fees');
    const refs = this.cases();
    if (!refs) throw new PaymentsError('unavailable', 'cases are not available in this cell');
    const kase = await refs.applicantCase(caller.personId, caseId);
    if (!kase) throw new PaymentsError('not-found', 'case not found');
    if (!kase.open) throw new PaymentsError('conflict', 'the case is closed');
    const ct = this.pack.caseTypes[kase.caseType];
    // The fee of the case type the case was opened under; if the pack has moved on, the institution confirms the fee first.
    if (!ct || ct.version !== kase.caseTypeVersion) throw new PaymentsError('conflict', 'the case type has changed since the case was opened; the institution confirms the fee');
    const fee = feeOf(ct, feeCode as string);
    if (!fee) throw new PaymentsError('not-found', 'this case type has no such fee');
    const { id, created } = await this.createSettling(caller, {
      caseId, tenantId: kase.tenantId, officeId: kase.officeId, caseType: kase.caseType, caseTypeVersion: kase.caseTypeVersion,
      feeCode: fee.code, amount: fee.amount, currency: this.pack.pack.currency.code, provider: this.provider.id, mode: this.provider.mode,
      idempotencyKey: key, requestDigest: requestDigest(caseId, fee.code), ttlSeconds: INTENT_TTL_SECONDS,
    });
    let found = await this.repo.intent(caller, id);
    if (!found) throw new PaymentsError('not-found', 'payment not found');
    // Not yet at the provider (new, or a retry after the provider timed out): the provider keeps one payment per intent,
    // so asking again cannot start a second charge.
    if (found.intent.state === 'created' && found.intent.expiresAt.getTime() > Date.now()) {
      const i = found.intent;
      let sent;
      try {
        sent = await this.provider.createPayment({
          intentId: i.id, amount: Number(i.amount), currency: i.currency, returnUrl: `${this.returnBase.replace(/\/$/, '')}/${i.id}`,
          merchant: this.provider.merchant(i.tenantId), correlationId: randomUUID(), payableUntil: i.expiresAt,
        });
      } catch (e) {
        if (e instanceof PaymentProviderUnavailable) throw new PaymentsError('unavailable', 'the payment provider did not answer; try again with the same Idempotency-Key');
        if (e instanceof PaymentRequestRejected) throw new PaymentsError('provider-refused', 'the payment provider refused the payment');
        throw e;
      }
      try {
        await this.repo.setRedirect(caller, i.id, sent.providerRef, sent.redirectUrl);
      } catch (e) {
        // The provider's webhook can arrive first (a payment recorded before its answer was lost): the intent has moved
        // on, and is answered as it now is.
        if (!(e instanceof PaymentsError && e.kind === 'conflict')) throw e;
        const now = await this.repo.intent(caller, id);
        if (!now || now.intent.state === 'created') throw e;
      }
      found = await this.repo.intent(caller, id);
      if (!found) throw new PaymentsError('not-found', 'payment not found');
    }
    return { created, intent: this.view(found.intent) };
  }

  /**
   * P8-AC1. A new attempt never starts while an earlier one may still be paid at the provider. The database refuses
   * (P8004, with the earlier attempt's id) until the provider's answer about it is applied: its page is cancelled if it
   * can still be paid, and a payment it already took is recorded (the fee is then paid, and the start refused as such).
   * Fails closed: if the provider does not answer, nothing starts (503).
   */
  private async createSettling(caller: Caller, n: NewIntent): Promise<{ id: string; created: boolean }> {
    for (let round = 0; ; round += 1) {
      try {
        return await this.repo.create(caller, n);
      } catch (e) {
        if (!(e instanceof PaymentsError && e.kind === 'unsettled')) throw e;
        if (round >= SETTLE_ROUNDS) throw new PaymentsError('conflict', 'another payment of this fee is being started; try again');
        await this.settle(e.openIntentId!);
      }
    }
  }

  /** Asks the provider about an attempt, closes its page if it can still be paid, and applies the answer. */
  private async settle(intentId: string): Promise<void> {
    const provider = this.provider.id;
    const correlationId = randomUUID();
    let s: ProviderPaymentStatus;
    try {
      s = await this.provider.paymentStatus(intentId, correlationId);
      if (s.state === 'awaiting' || s.state === 'declined') s = await this.provider.cancelPayment(intentId, correlationId);
    } catch (e) {
      if (!(e instanceof PaymentProviderUnavailable)) throw e;
      webhookMetrics.checked(provider, 'unavailable');
      throw new PaymentsError('unavailable', 'the payment provider did not answer about an earlier payment of this fee; try again');
    }
    if (s.state === 'awaiting' || s.state === 'declined' || s.intentId !== intentId) {
      webhookMetrics.checked(provider, 'unavailable');
      this.log.warn(`payment attempt check: provider ${provider} did not close intent ${intentId}`);
      throw new PaymentsError('unavailable', 'the payment provider did not close an earlier payment of this fee; try again');
    }
    const r = await this.apply(intentId, s);
    if (r === 'amount-mismatch' || r === 'unknown-intent') {
      throw new PaymentsError('under-review', 'an earlier payment of this fee is being checked with the provider; the institution has been told');
    }
  }

  /** Applies a final answer of the provider; counts it, and logs references only when it needs a person to look. */
  private async apply(intentId: string, s: ProviderPaymentStatus): Promise<CheckOutcome> {
    const provider = this.provider.id;
    const state = s.state as 'charged' | 'expired' | 'cancelled' | 'none';
    const r = await this.repo.applyProviderStatus({ provider, intentId, providerRef: s.providerRef, state,
      amount: state === 'charged' ? s.amount : null, currency: state === 'charged' ? s.currency : null });
    webhookMetrics.checked(provider, r.outcome);
    if (r.outcome === 'amount-mismatch' || r.outcome === 'duplicate-payment' || r.outcome === 'unknown-intent') {
      this.log.warn(`payment attempt check ${r.outcome}: provider ${provider}, intent ${intentId}`);
    }
    await this.closeAtProvider(r.cancelled);
    return r.outcome;
  }

  /**
   * A success closed other attempts of the fee in CIVORA; their pages are closed at the provider too. Best effort: a page
   * the provider did not close can still take a payment, which then arrives as `duplicate` (owed back) and is alerted on.
   */
  private async closeAtProvider(intentIds: string[]): Promise<void> {
    for (const id of intentIds) {
      try {
        const s = await this.provider.cancelPayment(id, randomUUID());
        if (s.state === 'charged') await this.apply(id, s);
        else if (s.state !== 'cancelled' && s.state !== 'expired' && s.state !== 'none') throw new PaymentProviderUnavailable('the page was not closed');
      } catch (e) {
        webhookMetrics.checked(this.provider.id, 'unavailable');
        this.log.warn(`payment attempt ${id} not closed at provider ${this.provider.id}: ${e instanceof Error ? e.name : 'error'}`);
      }
    }
  }

  /** P8-API2. The caller's payment, with its history; another person's → not found. */
  async get(caller: Caller, id: string): Promise<IntentView> {
    if (!UUID.test(id)) throw new PaymentsError('not-found', 'payment not found');
    const found = await this.repo.intent(caller, id);
    if (!found) throw new PaymentsError('not-found', 'payment not found');
    return this.view(found.intent, found.events);
  }

  /**
   * P8-A3, P8-SEC2, P8-SEC3. A provider's webhook, for the provider (no user). The provider's adapter checks the
   * signature over the raw body and the time window before anything in it is read; a refused webhook is counted and
   * nothing of it is kept. A verified payment event is applied in one transaction (migration 1766793600000): its event id
   * kept once, its amount and currency checked against the intent. Refund events are week 4.
   */
  async webhook(providerId: string, rawBody: Buffer | undefined, requestHeaders: Readonly<Record<string, string | string[] | undefined>>,
    now = new Date()): Promise<WebhookAnswer> {
    if (providerId !== this.provider.id) return this.refuse('unknown', 'unknown-provider');
    const provider = this.provider.id;
    if (!rawBody) return this.refuse(provider, 'malformed');
    // Only the headers the adapter reads, by the names it gives; a header sent twice is not a signature.
    const headers = new Map<string, string | undefined>();
    for (const name of this.provider.webhookHeaders) {
      const v = requestHeaders[name];
      headers.set(name, typeof v === 'string' ? v : undefined);
    }
    let event;
    try {
      event = this.provider.verifyWebhook(rawBody, Object.fromEntries(headers), now);
    } catch (e) {
      if (e instanceof WebhookRejected) return this.refuse(provider, e.reason);
      throw e;
    }
    if (event.kind !== 'payment.succeeded' && event.kind !== 'payment.failed') return this.refuse(provider, 'unsupported');
    const r = await this.repo.applyProviderEvent({ provider, eventId: event.eventId, kind: event.kind, intentId: event.intentId,
      providerRef: event.providerRef, amount: event.amount, currency: event.currency, occurredAt: event.occurredAt });
    webhookMetrics.accepted(provider, r.outcome);
    // References only: never the body, a header or an amount reported by the provider.
    if (r.outcome === 'amount-mismatch' || r.outcome === 'duplicate-payment' || r.outcome === 'unknown-intent') {
      this.log.warn(`payment webhook ${r.outcome}: provider ${provider}, event ${event.eventId}, intent ${r.intentId ?? 'none'}`);
    }
    await this.closeAtProvider(r.cancelled);
    return { accepted: true, outcome: r.outcome };
  }

  private refuse(provider: string, reason: WebhookRejection): WebhookAnswer {
    webhookMetrics.rejected(provider, reason);
    return { accepted: false, reason };
  }

  /** The caller's payments, newest first. */
  async mine(caller: Caller): Promise<IntentView[]> {
    return (await this.repo.mine(caller, 100)).map((i) => this.view(i));
  }

  async close(): Promise<void> {
    await this.repo.close();
  }
}
