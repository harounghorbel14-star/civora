import { createHmac, randomBytes } from 'node:crypto';
import { type CreatedPayment, type CreatePayment, PaymentProviderUnavailable, PaymentRequestRejected, type ProviderPaymentStatus, type Refund,
  type SettlementLine, type WebhookKind } from '../../../ports/payment-provider';

/**
 * A SIMULATED card gateway: the provider's side, for development and tests only (decision P8-DEC1 (a); register entry
 * F-01 is NOT STARTED, class 3). No money moves; there is no card, no card number, no merchant account. It keeps a
 * ledger of what it "charged", so that tests can check that no fee was charged twice (P8-AC1), and produces the
 * settlement lines that reconciliation reads (P8-D4).
 *
 * Its webhooks are signed as docs/phase-8/01 §4 sets for the simulated provider: HMAC-SHA-256 over
 * `<unix seconds>.<body>`, in the header `x-sim-signature: t=<unix seconds>,v1=<hex>`. A real provider's adapter
 * replaces this scheme with the provider's own and passes the same contract tests.
 *
 * Its page can be paid until the time CIVORA gives (`payableUntil`) and until CIVORA cancels it; after that the
 * citizen's payment is refused there and nothing is charged.
 *
 * Faults can be injected (docs/phase-8/01 §5): a creation that times out before or after the payment is recorded, a
 * status check or cancellation that times out, or a webhook that reports another amount than the one charged.
 */
export interface SimulatedWebhook {
  body: Buffer;
  headers: Record<string, string>;
}

export type CreateFault = 'timeout-before-record' | 'timeout-after-record';

/** What the simulated page shows. `closed`: cancelled by CIVORA, or past the time CIVORA gave; nothing can be charged. */
export interface SimulatedPage {
  amount: number; currency: string; merchant: string; state: 'awaiting' | 'declined' | 'charged' | 'closed'; returnUrl: string; payableUntil: Date;
}

interface SimPayment {
  providerRef: string;
  intentId: string;
  amount: number;
  currency: string;
  merchant: string;
  payableUntil: Date;
  /** Where the page sends the citizen back (CIVORA's return page). */
  returnUrl: string;
  state: 'awaiting' | 'charged' | 'declined' | 'cancelled';
  chargedOn: string | null;
  /** The event that reported the charge, delivered again (same id) when the page is completed again. */
  successEvent: { id: string; at: Date } | null;
  refunds: Map<string, { providerRefundRef: string; amount: number; on: string; event: { id: string; at: Date } }>;
}

export const SIM_SIGNATURE_HEADER = 'x-sim-signature';

const ref = (prefix: string) => `${prefix}_${randomBytes(18).toString('base64url')}`;
const day = (d: Date) => d.toISOString().slice(0, 10);

export class SimulatedCardGateway {
  private readonly payments = new Map<string, SimPayment>();
  private readonly byIntent = new Map<string, string>();
  private readonly faults: CreateFault[] = [];
  private statusFaults = 0;
  /** Every webhook the gateway sent, in order. */
  readonly sent: SimulatedWebhook[] = [];

  constructor(
    private readonly secret: Buffer,
    private readonly opts: { pageBase: string; clock?: () => Date },
  ) {
    if (secret.length < 32) throw new Error('the simulated gateway needs a webhook secret of at least 32 bytes');
  }

  private now(): Date {
    return this.opts.clock ? this.opts.clock() : new Date();
  }

  /** The next creation fails with this fault. */
  failNextCreate(f: CreateFault): void {
    this.faults.push(f);
  }

  /** The next status check or cancellation times out. */
  failNextStatus(): void {
    this.statusFaults += 1;
  }

  /**
   * Week 6 (chaos tests, docs/phase-8/01 §5): forgets the faults set and not met yet. Faults are met by whichever call
   * comes next, so a round of concurrent clients can end with some left; the next round starts without them.
   */
  clearFaults(): void {
    this.faults.length = 0;
    this.statusFaults = 0;
  }

  /** One payment per intent: a retry (after a timeout) returns the payment already recorded. */
  create(p: CreatePayment): CreatedPayment {
    const fault = this.faults.shift();
    if (fault === 'timeout-before-record') throw new PaymentProviderUnavailable('simulated gateway: timed out (nothing recorded)');
    let r = this.byIntent.get(p.intentId);
    if (!r) {
      if (!(p.payableUntil instanceof Date) || p.payableUntil.getTime() <= this.now().getTime()) {
        throw new PaymentRequestRejected('simulated gateway: the payment would close before it opens');
      }
      r = ref('pay');
      this.payments.set(r, { providerRef: r, intentId: p.intentId, amount: p.amount, currency: p.currency, merchant: p.merchant,
        payableUntil: p.payableUntil, returnUrl: p.returnUrl, state: 'awaiting', chargedOn: null, successEvent: null, refunds: new Map() });
      this.byIntent.set(p.intentId, r);
    }
    if (fault === 'timeout-after-record') throw new PaymentProviderUnavailable('simulated gateway: timed out (the payment was recorded)');
    const existing = this.payments.get(r)!;
    if (existing.amount !== p.amount || existing.currency !== p.currency) throw new PaymentRequestRejected('simulated gateway: the intent was created with another amount');
    return { providerRef: r, redirectUrl: `${this.opts.pageBase.replace(/\/$/, '')}/pay/${encodeURIComponent(r)}` };
  }

  /**
   * The citizen on the gateway's page approves or is declined. A payment is charged at most once: completing a charged
   * payment again only delivers its success webhook again, with the same event id. `reportedAmount` makes the webhook
   * report another amount than the one charged (a fault for the amount check, P8-SEC3).
   */
  complete(providerRef: string, outcome: 'approve' | 'decline', faults: { reportedAmount?: number } = {}): SimulatedWebhook {
    const p = this.payments.get(providerRef);
    if (!p) throw new PaymentRequestRejected('simulated gateway: no such payment');
    const at = this.now();
    if (p.state === 'charged') return this.webhook(p.successEvent!.id, 'payment.succeeded', p, p.amount, p.successEvent!.at);
    // The page is closed: nothing is charged and nothing is sent.
    if (p.state === 'cancelled') throw new PaymentRequestRejected('simulated gateway: this payment was cancelled');
    if (at.getTime() > p.payableUntil.getTime()) throw new PaymentRequestRejected('simulated gateway: this payment page has expired');
    if (outcome === 'decline') {
      p.state = 'declined';
      return this.webhook(ref('evt'), 'payment.failed', p, p.amount, at);
    }
    p.state = 'charged';
    p.chargedOn = day(at);
    p.successEvent = { id: ref('evt'), at };
    return this.webhook(p.successEvent.id, 'payment.succeeded', p, faults.reportedAmount ?? p.amount, at);
  }

  /**
   * What the gateway's page shows for a payment (week 3, docs/phase-8/01 §4.2): its amount, the merchant, whether it can
   * still be paid, and where it sends the citizen back. Null for an unknown reference.
   */
  page(providerRef: string): SimulatedPage | null {
    const p = this.payments.get(providerRef);
    if (!p) return null;
    const state = p.state === 'charged' ? 'charged'
      : p.state === 'cancelled' || this.now().getTime() > p.payableUntil.getTime() ? 'closed'
        : p.state;
    return { amount: p.amount, currency: p.currency, merchant: p.merchant, state, returnUrl: p.returnUrl, payableUntil: p.payableUntil };
  }

  /** A token for the page's form: only a page the gateway served can approve or decline its payment. */
  pageToken(providerRef: string): string {
    return createHmac('sha256', this.secret).update(`page.${providerRef}`).digest('base64url');
  }

  /** What the gateway knows of an intent's payment (docs/phase-8/01 §2.3). */
  status(intentId: string): ProviderPaymentStatus {
    this.statusFault();
    return this.view(intentId);
  }

  /** Closes the page of an intent's payment; a payment already charged stays charged. */
  cancel(intentId: string): ProviderPaymentStatus {
    this.statusFault();
    const r = this.byIntent.get(intentId);
    const p = r ? this.payments.get(r) : undefined;
    if (p && p.state !== 'charged') p.state = 'cancelled';
    return this.view(intentId);
  }

  private view(intentId: string): ProviderPaymentStatus {
    const r = this.byIntent.get(intentId);
    if (!r) return { intentId, providerRef: null, state: 'none', amount: null, currency: null };
    const p = this.payments.get(r)!;
    if (p.state === 'charged') return { intentId, providerRef: r, state: 'charged', amount: p.amount, currency: p.currency };
    const closed = p.state === 'cancelled' ? 'cancelled' : this.now().getTime() > p.payableUntil.getTime() ? 'expired' : p.state;
    return { intentId, providerRef: r, state: closed, amount: null, currency: null };
  }

  private statusFault(): void {
    if (this.statusFaults > 0) {
      this.statusFaults -= 1;
      throw new PaymentProviderUnavailable('simulated gateway: timed out');
    }
  }

  /** One refund per refund id; never more than what is left of the charge. */
  refund(r: Refund): { providerRefundRef: string; webhook: SimulatedWebhook } {
    const p = this.payments.get(r.providerRef);
    if (!p || p.state !== 'charged') throw new PaymentRequestRejected('simulated gateway: nothing charged to refund');
    const done = p.refunds.get(r.refundId);
    if (done) return { providerRefundRef: done.providerRefundRef, webhook: this.webhook(done.event.id, 'refund.succeeded', p, done.amount, done.event.at, r.refundId) };
    const refunded = [...p.refunds.values()].reduce((s, x) => s + x.amount, 0);
    if (!Number.isSafeInteger(r.amount) || r.amount < 1 || r.amount > p.amount - refunded || r.currency !== p.currency) {
      throw new PaymentRequestRejected('simulated gateway: the refund is above what is left of the charge');
    }
    const at = this.now();
    const entry = { providerRefundRef: ref('rfd'), amount: r.amount, on: day(at), event: { id: ref('evt'), at } };
    p.refunds.set(r.refundId, entry);
    return { providerRefundRef: entry.providerRefundRef, webhook: this.webhook(entry.event.id, 'refund.succeeded', p, r.amount, at, r.refundId) };
  }

  /**
   * Week 5, for tests of reconciliation (docs/phase-8/01 §6): changes the settlement the gateway gives, as a provider's
   * file could be wrong or late: a line dropped, an amount changed, a line added. Null: the file as the ledger has it.
   */
  settlementEdit: ((lines: SettlementLine[]) => SettlementLine[]) | null = null;

  /** A merchant's settlement for a day (UTC): every charge and refund made for it that day. */
  settlement(on: string, merchant: string): SettlementLine[] {
    const lines: SettlementLine[] = [];
    for (const p of this.payments.values()) {
      if (p.merchant !== merchant) continue;
      if (p.chargedOn === on) lines.push({ providerRef: p.providerRef, intentId: p.intentId, kind: 'payment', amount: p.amount, currency: p.currency, settledOn: on });
      for (const [refundId, r] of p.refunds) {
        if (r.on === on) lines.push({ providerRef: p.providerRef, intentId: p.intentId, kind: 'refund', refundId, amount: r.amount, currency: p.currency, settledOn: on });
      }
    }
    return this.settlementEdit ? this.settlementEdit(lines) : lines;
  }

  /** How many times each intent was charged (P8-AC1: never more than once). */
  charges(): Map<string, number> {
    const out = new Map<string, number>();
    for (const p of this.payments.values()) if (p.state === 'charged') out.set(p.intentId, (out.get(p.intentId) ?? 0) + 1);
    return out;
  }

  /** Signs a body as the gateway does, at a given time: for tests of stale and altered webhooks. */
  sign(body: Buffer, at: Date): SimulatedWebhook {
    const t = Math.floor(at.getTime() / 1000);
    const v1 = createHmac('sha256', this.secret).update(`${t}.`).update(body).digest('hex');
    return { body, headers: { 'content-type': 'application/json', [SIM_SIGNATURE_HEADER]: `t=${t},v1=${v1}` } };
  }

  private webhook(id: string, kind: WebhookKind, p: SimPayment, amount: number, at: Date, refundId?: string): SimulatedWebhook {
    const body = Buffer.from(JSON.stringify({
      id, type: kind, created: at.toISOString(),
      data: { payment: p.providerRef, order: p.intentId, amount, currency: p.currency, ...(refundId ? { refund: refundId } : {}) },
    }));
    const w = this.sign(body, this.now());
    this.sent.push(w);
    return w;
  }
}
