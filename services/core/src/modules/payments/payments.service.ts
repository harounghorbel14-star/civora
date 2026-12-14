import { createHash, randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { feeOf, type Label, type LoadedPack } from '@civora/country-packs';
import type { LedgerAction, PolicyEngine } from '@civora/policies';
import type { CaseReferences } from '../cases/public-api';
import { type PaymentProvider, PaymentProviderUnavailable, type ProviderPaymentStatus, PaymentRequestRejected, WebhookRejected } from '../integrations/public-api';
import { fraudMetrics, paymentMetrics, reconciliationMetrics, refundMetrics, webhookMetrics, type WebhookRejection } from './payments.metrics';
import { type BatchRow, type Caller, type CheckOutcome, type DifferenceRow, type FraudLimits, type FraudRule, type FraudSignalRow, type IntentEventRow,
  type IntentRow, type NewIntent, PaymentsError, type PaymentsRepository, type ReceiptRow, type ReconcileResult, type RefundRow, type RefundWebhookOutcome, type WebhookOutcome } from './payments.repository';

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
const isStaff = (c: Caller | StaffCaller): c is StaffCaller => 'units' in c && typeof c.tenantId === 'string';

/** The digest of what an Idempotency-Key was first used for: the case and the fee (the only inputs). */
export function requestDigest(caseId: string, feeCode: string): string {
  return createHash('sha256').update(`${caseId}\n${feeCode}`).digest('hex');
}

/** Week 4: the digest of what a refund's Idempotency-Key was first used for (the payment, the amount, the reason). */
export function refundDigest(intentId: string, amount: number, reason: string): string {
  return createHash('sha256').update(`${intentId}\n${amount}\n${reason}`).digest('hex');
}

export const REFUND_REASONS = ['second-charge', 'institution-decision'] as const;
export interface RefundInput { amount?: unknown; reason?: unknown }

/**
 * P8-F3 (week 4). A refund as the API shows it. The payer sees a refund once the institution has approved it (its
 * deliberation is its own); staff see every refund, who asked and who decided, and whether they may decide it now.
 */
export interface RefundView {
  id: string; reference: string; intentId: string; amount: number; currency: string; reason: string; state: string;
  needsApproval: boolean; requestedAt: string; decidedAt: string | null; settledAt: string | null; receiptId: string | null;
  /** Staff only. */
  requestedBy?: string; decidedBy?: string | null; requestedByMe?: boolean; canDecide?: boolean;
}

/**
 * P8-F2 (week 4). A receipt. Its legal value is an open question for counsel (Q8-4): every receipt is shown as a
 * prototype, and as simulated while the provider is.
 */
export interface ReceiptView {
  id: string; number: number; kind: 'payment' | 'refund'; intentId: string; intentReference: string; refundReference: string | null;
  refersTo: string | null; caseId: string; feeCode: string; fee: { label: Label; basis: string } | null; amount: number; currency: string;
  minorUnits: number; provider: string; simulated: boolean; prototype: true; secondCharge: boolean; movedAt: string; issuedAt: string;
}

export interface StartInput { caseId?: unknown; feeCode?: unknown }

/** What the API answers about an intent. The redirect is given only while the payment is open at the provider. */
export interface IntentView {
  id: string; reference: string; caseId: string; feeCode: string;
  fee: { label: Label; basis: string } | null;
  amount: number; currency: string; minorUnits: number; state: string;
  provider: string; simulated: boolean; redirectUrl: string | null; expiresAt: string; paidAt: string | null; version: number;
  createdAt: string; updatedAt: string;
  /** Week 4: a second charge of a paid fee (owed back); what has been refunded; the payment's receipt. */
  secondCharge: boolean; refundedAmount: number; receiptId: string | null;
  events?: { seq: number; at: string; kind: string; source: string; state: string }[];
  refunds?: RefundView[];
}

/** A member of an institution's staff, from the verified token and iam at this request (as in the cases module). */
export interface StaffCaller extends Caller {
  tenantId: string; tenantAdmin: boolean; actors: StaffActor[]; units: string[]; supervised: string[];
}
export type StaffActor = 'officer' | 'supervisor' | 'finance';

/**
 * The roles of a staff token as actor kinds: the case roles (the same mapping as the cases module), and, from week 5,
 * `finance`: the institution's finance staff, who read its reconciliation with the provider (P8-D4). Finance alone
 * gives no access to cases or their payments.
 */
export function staffActors(roles: readonly string[]): StaffActor[] {
  const out: StaffActor[] = [];
  if (roles.includes('case-handler') || roles.includes('officer')) out.push('officer');
  if (roles.includes('supervisor')) out.push('supervisor');
  if (roles.includes('finance')) out.push('finance');
  return out;
}

/**
 * Where a fee of a case stands. `paid` and `refunded` are final (at most one success per fee: P8-AC1); `in-progress`: an
 * attempt is open at the provider; `declined`: the last attempt was declined (another can start); `unpaid` otherwise.
 */
export type FeeStatus = 'unpaid' | 'in-progress' | 'declined' | 'paid' | 'refunded';

export interface CaseFeeView {
  code: string;
  /** From the case type the case was opened under; null if the country pack has moved on since. */
  label: Label | null; basis: string | null;
  amount: number; status: FeeStatus;
  /** The paid attempt, else the latest one. */
  intentId: string | null; reference: string | null; paidAt: string | null;
  /** Week 4: what was refunded of the fee's payment, and its receipt. */
  refundedAmount: number; receiptId: string | null;
  /** The applicant can start a payment now (always false for staff). */
  canPay: boolean;
}

/** A change of a payment of the case. Staff see every change and its source; the applicant the ones that matter to them. */
export interface CasePaymentEventView { at: string; intentId: string; reference: string; feeCode: string; kind: string; state: string; source?: string }

/**
 * Week 4: a charge the provider made for the case (a fee's payment or a second charge), with its receipt and refunds.
 * For staff: what is left to refund, and whether they may start a refund now (Cedar `payment:refund`).
 */
export interface CaseChargeView {
  intentId: string; reference: string; feeCode: string; amount: number; state: string; secondCharge: boolean; refundedAmount: number;
  paidAt: string | null; receiptId: string | null; refunds: RefundView[];
  /** Staff only. */
  refundable?: number; canRefund?: boolean;
}

/** P8-F1 (week 3): the fees of a case and its payments, for the applicant or for the institution's staff. */
export interface CasePaymentsView {
  caseId: string; currency: string; minorUnits: number; simulated: boolean;
  fees: CaseFeeView[]; history: CasePaymentEventView[];
  /** Week 4: every charge, with receipts and refunds. */
  charges: CaseChargeView[];
  /** Staff only: refunds above this amount need a second member of staff (PROPOSED DEFAULT pending Q8-5). */
  refundApprovalAbove?: number;
}

/** What the applicant sees of a payment's history (not the hand-over to the provider, nor what only staff resolve). */
const APPLICANT_KINDS = new Set(['created', 'succeeded', 'failed', 'cancelled', 'expired', 'duplicate', 'refund-succeeded', 'refund-failed']);
const PAID = new Set(['succeeded', 'refund-pending', 'partially-refunded']);
/** The states of a charge the provider made. */
const CHARGED = new Set(['succeeded', 'duplicate', 'refund-pending', 'partially-refunded', 'refunded']);
/** A refund the payer sees: approved by the institution, or settled. */
const PAYER_REFUND_STATES = new Set(['approved', 'pending', 'succeeded', 'failed']);
const OPEN_REFUND = new Set(['awaiting-approval', 'approved', 'pending']);
/** How many approved refunds one round sends to the provider. */
const REFUND_SEND_BATCH = 20;

/** Week 5 (P8-D4): how many days back staff may reconcile a day again, and the schedule reconciles days it missed. */
export const RECONCILE_STAFF_DAYS = 90;
export const RECONCILE_SCHEDULE_DAYS = 7;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** A day that exists, as YYYY-MM-DD (not 2026-13-01, nor 2026-02-30, which Date.parse takes for 2026-03-02). */
const isDay = (d: unknown): d is string => typeof d === 'string' && DAY.test(d) && !Number.isNaN(Date.parse(d)) && addDays(d, 0) === d;

/** The day (YYYY-MM-DD) a time falls on in a time zone. */
export function dayIn(timeZone: string, at: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(at);
  const get = (t: string): string => parts.find((p) => p.type === t)!.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}
/** A calendar day `n` days after `day` (negative: before). */
export function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}
/** When a day ends in a time zone (the next day's midnight there). */
export function dayEnd(timeZone: string, day: string): Date {
  const next = addDays(day, 1);
  // The zone's offset at that moment, found from the UTC midnight of the next day and corrected once (no zone moves twice in a day).
  const guess = Date.parse(`${next}T00:00:00Z`);
  const offset = (at: number): number => {
    const p = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit',
      minute: '2-digit', second: '2-digit' }).formatToParts(new Date(at));
    const g = (t: string): number => Number(p.find((x) => x.type === t)!.value);
    return Date.UTC(g('year'), g('month') - 1, g('day'), g('hour'), g('minute'), g('second')) - at;
  };
  const first = guess - offset(guess);
  return new Date(guess - offset(first));
}

/** P8-D4 (week 5). The canonical form of a settlement file, whose SHA-256 is kept with the batch. */
export function settlementDigest(lines: readonly { providerRef: string; intentId: string; kind: string; refundId?: string; amount: number; currency: string;
  settledOn: string }[]): string {
  const canon = lines.map((l) => [l.kind, l.providerRef, l.intentId, l.refundId ?? '', l.amount, l.currency, l.settledOn].join('\t')).join('\n');
  return createHash('sha256').update(canon).digest('hex');
}

/**
 * P8-D4, P8-API4 (week 5). A reconciliation batch as the institution's finance staff see it: one settlement file of one
 * day, what CIVORA expected and what the file held, and how many differences (open: for a person). `current`: the
 * latest batch of its day. Simulated provider only (P8-DEC1 (a)).
 */
export interface ReconciliationBatchView {
  id: string; provider: string; simulated: boolean; settlementDate: string; timeZone: string; currency: string; minorUnits: number;
  state: 'matched' | 'differences'; source: 'schedule' | 'staff'; requestedBy: string | null; current: boolean; createdAt: string;
  fileDigest: string; lineCount: number;
  payments: { expected: number; expectedAmount: number; found: number; foundAmount: number };
  refunds: { expected: number; expectedAmount: number; found: number; foundAmount: number };
  differences: number; openDifferences: number;
}
/** A difference, by intent, refund and provider reference (never by card). */
export interface ReconciliationDifferenceView {
  seq: number; kind: DifferenceRow['kind']; resolution: 'open' | 'applied'; line: number | null; intentId: string | null; intentReference: string | null;
  refundId: string | null; refundReference: string | null; providerRef: string | null;
  expected: { amount: number; currency: string } | null; found: { amount: number; currency: string } | null; outcome: DifferenceRow['outcome'];
}
export interface ReconciliationReportView extends ReconciliationBatchView { differenceList: ReconciliationDifferenceView[] }
/** What a run did: the batch, and whether it was new (`reconciled`) or the schedule's earlier one (`already-done`). */
export interface ReconciliationRunView { outcome: 'reconciled' | 'already-done'; batch: ReconciliationReportView }

/**
 * P8-SEC4 (week 6; docs/phase-8/01 §7). A payment alert (a fraud signal) as the institution's finance staff read it: the
 * rule, its window, the count and the threshold it went above (PROPOSED pending Q8-8: `thresholdProposed`), and the
 * attempts counted (the latest 50) by reference and case. Never the person: a per-person alert shows their attempts.
 */
export interface PaymentAlertView {
  id: string; rule: FraudRule; subject: 'person' | 'institution'; provider: string; window: { start: string; end: string };
  observed: number; threshold: number; thresholdProposed: true; createdAt: string;
  payments: { intentId: string; reference: string; caseId: string; state: string; startedAt: string }[];
}

/** What the webhook endpoint answers the provider. */
export type WebhookAnswer = { accepted: true; outcome: WebhookOutcome | RefundWebhookOutcome } | { accepted: false; reason: WebhookRejection };

/**
 * Payments (Phase 8 weeks 1 to 4: P8-F1, P8-F2, P8-F3, P8-API1, P8-API2, P8-A3, P8-AC1; docs/phase-8/01). A citizen pays a fee of their own open case on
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
    private readonly policy: PolicyEngine,
    /** Week 4: refunds above this many minor units need a second member of staff. PROPOSED DEFAULT 0 (every refund), pending Q8-5. */
    private readonly refundApprovalAbove = 0,
  ) {
    if (!Number.isSafeInteger(refundApprovalAbove) || refundApprovalAbove < 0) throw new Error('the refund approval threshold is a whole number of minor units, 0 or more');
  }

  private refundView(r: RefundRow, receipts: ReceiptRow[], staff: StaffCaller | null, mayApprove = false): RefundView {
    const receipt = receipts.find((x) => x.kind === 'refund' && x.refundId === r.id);
    return {
      id: r.id, reference: r.reference, intentId: r.intentId, amount: Number(r.amount), currency: r.currency, reason: r.reason, state: r.state,
      needsApproval: r.needsApproval, requestedAt: r.requestedAt.toISOString(), decidedAt: r.decidedAt ? r.decidedAt.toISOString() : null,
      settledAt: r.settledAt ? r.settledAt.toISOString() : null, receiptId: receipt?.id ?? null,
      ...(staff ? { requestedBy: r.requestedBy, decidedBy: r.decidedBy, requestedByMe: r.requestedBy === staff.personId,
        canDecide: r.state === 'awaiting-approval' && r.requestedBy !== staff.personId && mayApprove } : {}),
    };
  }

  private receiptView(r: ReceiptRow): ReceiptView {
    const ct = this.pack.caseTypes[r.caseType];
    const fee = ct ? feeOf(ct, r.feeCode) : null;
    return {
      id: r.id, number: Number(r.number), kind: r.kind, intentId: r.intentId, intentReference: r.intentReference, refundReference: r.refundReference,
      refersTo: r.refersTo, caseId: r.caseId, feeCode: r.feeCode, fee: fee ? { label: fee.label, basis: fee.basis } : null, amount: Number(r.amount),
      currency: r.currency, minorUnits: this.pack.pack.currency.minorUnits, provider: r.provider, simulated: r.mode === 'simulated', prototype: true,
      secondCharge: r.secondCharge, movedAt: r.movedAt.toISOString(), issuedAt: r.issuedAt.toISOString(),
    };
  }

  private view(i: IntentRow, events?: IntentEventRow[], receipts: ReceiptRow[] = [], refunds?: RefundRow[]): IntentView {
    const ct = this.pack.caseTypes[i.caseType];
    const fee = ct && ct.version === i.caseTypeVersion ? feeOf(ct, i.feeCode) : null;
    return {
      id: i.id, reference: i.reference, caseId: i.caseId, feeCode: i.feeCode,
      fee: fee ? { label: fee.label, basis: fee.basis } : null,
      amount: Number(i.amount), currency: i.currency, minorUnits: this.pack.pack.currency.minorUnits, state: i.state,
      provider: i.provider, simulated: i.mode === 'simulated',
      redirectUrl: i.state === 'pending' && i.expiresAt.getTime() > Date.now() ? i.redirectUrl : null,
      expiresAt: i.expiresAt.toISOString(), paidAt: i.paidAt ? i.paidAt.toISOString() : null, version: i.version, createdAt: i.createdAt.toISOString(), updatedAt: i.updatedAt.toISOString(),
      secondCharge: i.secondCharge, refundedAmount: Number(i.refundedAmount), receiptId: receipts.find((r) => r.kind === 'payment')?.id ?? null,
      ...(events ? { events: events.map((e) => ({ seq: e.seq, at: e.at.toISOString(), kind: e.kind, source: e.source, state: e.state })) } : {}),
      ...(refunds ? { refunds: refunds.filter((r) => PAYER_REFUND_STATES.has(r.state)).map((r) => this.refundView(r, receipts, null)) } : {}),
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
    return { created, intent: this.view(found.intent, undefined, found.receipts) };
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
    // The payer's history: not the institution's deliberation on a refund, nor what only staff resolve.
    return this.view(found.intent, found.events.filter((e) => APPLICANT_KINDS.has(e.kind) || !e.kind.startsWith('refund-')), found.receipts, found.refunds);
  }

  /**
   * P8-A3, P8-SEC2, P8-SEC3. A provider's webhook, for the provider (no user). The provider's adapter checks the
   * signature over the raw body and the time window before anything in it is read; a refused webhook is counted and
   * nothing of it is kept. A verified payment event is applied in one transaction (migration 1766793600000): its event id
   * kept once, its amount and currency checked against the intent. A refund event (week 4, migration 1767139200000) the
   * same way, against the refund it names.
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
    if (event.kind === 'refund.succeeded' || event.kind === 'refund.failed') {
      if (!event.refundId) return this.refuse(provider, 'malformed');
      const f = await this.repo.applyRefundEvent({ provider, eventId: event.eventId, kind: event.kind, intentId: event.intentId, refundId: event.refundId,
        providerRef: event.providerRef, amount: event.amount, currency: event.currency, occurredAt: event.occurredAt });
      refundMetrics.webhook(provider, f.outcome);
      if (f.outcome === 'amount-mismatch' || f.outcome === 'unknown-refund') {
        this.log.warn(`refund webhook ${f.outcome}: provider ${provider}, event ${event.eventId}, refund ${f.refundId ?? 'none'}`);
      }
      return { accepted: true, outcome: f.outcome };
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

  /**
   * P8-F1 (week 3; docs/phase-8/01 §2.1, §2.4). The fees of a case and its payments. The applicant reads their own case;
   * a member of staff a case the cases module lets them read, then only if Cedar `payment:view` allows it for the office
   * that holds the case now (WP1, FWP1). Anything else, or a case that does not exist → not found. The database checks
   * again (migration 1766966400000).
   */
  async casePayments(caller: Caller | StaffCaller, caseId: string, now = new Date()): Promise<CasePaymentsView> {
    if (!UUID.test(caseId)) throw new PaymentsError('not-found', 'case not found');
    const id = caseId.toLowerCase();
    const refs = this.cases();
    if (!refs) throw new PaymentsError('unavailable', 'cases are not available in this cell');
    const staff = isStaff(caller) ? caller : null;
    let kase;
    let may: ((action: 'payment:refund' | 'payment:refund-approve', requestedBy?: string) => boolean) | null = null;
    if (staff) {
      const a = await this.staffCase(staff, id, 'payment:view');
      kase = a.kase;
      may = a.may;
    } else {
      if (caller.tenantId) throw new PaymentsError('forbidden', 'a member of staff reads payments as staff');
      kase = await refs.applicantCase(caller.personId, id);
      if (!kase) throw new PaymentsError('not-found', 'case not found');
    }
    const attempts = await this.repo.caseIntents(caller, id);
    const ct = this.pack.caseTypes[kase.caseType];
    const current = !!ct && ct.version === kase.caseTypeVersion;
    const codes = [...(current ? (ct.fees ?? []).map((f) => f.code) : [])];
    for (const a of attempts) if (!codes.includes(a.intent.feeCode)) codes.push(a.intent.feeCode);
    const fees = codes.map((code): CaseFeeView => {
      const fee = current ? feeOf(ct, code) : null;
      const mine = attempts.filter((a) => a.intent.feeCode === code).map((a) => a.intent);
      // The fee's payment: never a second charge, whatever its refund state (P8-AC1).
      const paid = mine.find((i) => !i.secondCharge && (PAID.has(i.state) || i.state === 'refunded'));
      const latest = mine[mine.length - 1];
      let status: FeeStatus = 'unpaid';
      if (paid) status = paid.state === 'refunded' ? 'refunded' : 'paid';
      else if (latest && (latest.state === 'created' || latest.state === 'pending') && latest.expiresAt.getTime() > now.getTime()) status = 'in-progress';
      else if (latest?.state === 'failed') status = 'declined';
      const shown = paid ?? latest;
      return {
        code, label: fee?.label ?? null, basis: fee?.basis ?? null, amount: fee ? fee.amount : Number(shown?.amount ?? 0), status,
        intentId: shown?.id ?? null, reference: shown?.reference ?? null, paidAt: paid?.paidAt ? paid.paidAt.toISOString() : null,
        refundedAmount: paid ? Number(paid.refundedAmount) : 0,
        receiptId: paid ? attempts.find((a) => a.intent.id === paid.id)?.receipts.find((r) => r.kind === 'payment')?.id ?? null : null,
        canPay: !staff && kase.open && !!fee && (status === 'unpaid' || status === 'declined'),
      };
    });
    const mayRefund = may ? may('payment:refund') : false;
    const charges: CaseChargeView[] = attempts.filter((a) => CHARGED.has(a.intent.state)).map(({ intent: i, refunds, receipts }) => {
      const open = refunds.some((r) => OPEN_REFUND.has(r.state));
      const refundable = ['succeeded', 'duplicate', 'partially-refunded'].includes(i.state) && !open ? Number(i.amount) - Number(i.refundedAmount) : 0;
      const shown = staff ? refunds : refunds.filter((r) => PAYER_REFUND_STATES.has(r.state));
      return {
        intentId: i.id, reference: i.reference, feeCode: i.feeCode, amount: Number(i.amount), state: i.state, secondCharge: i.secondCharge,
        refundedAmount: Number(i.refundedAmount), paidAt: i.paidAt ? i.paidAt.toISOString() : null,
        receiptId: receipts.find((r) => r.kind === 'payment')?.id ?? null,
        refunds: shown.map((r) => this.refundView(r, receipts, staff, !!may && r.state === 'awaiting-approval' && may('payment:refund-approve', r.requestedBy))),
        ...(staff ? { refundable, canRefund: mayRefund && refundable > 0 } : {}),
      };
    });
    const history: CasePaymentEventView[] = [];
    for (const { intent: i, events } of attempts) {
      for (const e of events) {
        if (!staff && !APPLICANT_KINDS.has(e.kind)) continue;
        history.push({ at: e.at.toISOString(), intentId: i.id, reference: i.reference, feeCode: i.feeCode, kind: e.kind, state: e.state,
          ...(staff ? { source: e.source } : {}) });
      }
    }
    history.sort((a, b) => a.at.localeCompare(b.at));
    return { caseId: id, currency: this.pack.pack.currency.code, minorUnits: this.pack.pack.currency.minorUnits,
      simulated: this.provider.mode === 'simulated', fees, history, charges, ...(staff ? { refundApprovalAbove: this.refundApprovalAbove } : {}) };
  }

  /**
   * Staff and a case: the cases module says where it is held now (and whether they may learn of it at all), then Cedar
   * decides `action` for that office (WP1-WP3, FWP1, FWP2). Refused: 404 if they may not even see the case's payments,
   * 403 if they may see them but not do this. Returns the case and the decision for the other payment actions.
   */
  private async staffCase(staff: StaffCaller, caseId: string, action: 'payment:view' | 'payment:refund' | 'payment:refund-approve', requestedBy?: string) {
    const refs = this.cases();
    if (!refs) throw new PaymentsError('unavailable', 'cases are not available in this cell');
    // The cases module knows case roles only: finance is not one.
    const kase = await refs.staffCase({ ...staff, actors: staff.actors.filter((a): a is 'officer' | 'supervisor' => a !== 'finance') }, caseId);
    if (!kase || !kase.officeId || !kase.officeTenantId) throw new PaymentsError('not-found', 'case not found');
    const facts = { id: staff.personId, tenant: staff.tenantId, memberOf: staff.units, supervises: staff.supervised, actors: staff.actors };
    const c = { id: caseId, tenant: kase.tenantId, office: kase.officeId, officeTenant: kase.officeTenantId };
    const decide = (a: 'payment:view' | 'payment:refund' | 'payment:refund-approve', by?: string): boolean =>
      this.policy.paymentDecision({ action: a, staff: facts, case: c, ...(a === 'payment:refund-approve' ? { requestedBy: by } : {}) }).allowed;
    if (!decide(action, requestedBy)) {
      if (action !== 'payment:view' && decide('payment:view')) {
        throw new PaymentsError('forbidden', action === 'payment:refund'
          ? 'a refund is started by a supervisor of the office that holds the case'
          : 'a refund is approved by a supervisor of the office that holds the case, never by the person who asked');
      }
      throw new PaymentsError('not-found', action === 'payment:view' ? 'case not found' : 'not found');
    }
    return { kase, may: (a: 'payment:refund' | 'payment:refund-approve', by?: string) => decide(a, by) };
  }

  /**
   * P8-F3 (week 4; docs/phase-8/01 §2.6). A member of staff starts a refund of a charge of a case the cases module lets
   * them read and Cedar `payment:refund` allows for the office that holds it now. The same Idempotency-Key with the same
   * request finds the same refund. Above the institution's threshold it waits for a second member of staff; otherwise
   * it is sent to the provider now. Proposed defaults pending Q8-5.
   */
  async requestRefund(staff: StaffCaller, intentId: string, idempotencyKey: unknown, body: RefundInput): Promise<{ created: boolean; refund: RefundView }> {
    if (!UUID.test(intentId)) throw new PaymentsError('not-found', 'payment not found');
    if (typeof idempotencyKey !== 'string' || !UUID.test(idempotencyKey)) invalid('the Idempotency-Key header is required: a UUID');
    const { amount, reason } = body;
    if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount < 1 || amount > 10_000_000) invalid('amount: a whole number of minor units, 1 or more');
    if (typeof reason !== 'string' || !(REFUND_REASONS as readonly string[]).includes(reason)) invalid(`reason: one of ${REFUND_REASONS.join(', ')}`);
    const id = intentId.toLowerCase();
    const where = await this.repo.staffCaseOf(staff, 'intent', id);
    if (!where) throw new PaymentsError('not-found', 'payment not found');
    await this.staffCase(staff, where.caseId, 'payment:refund');
    const r = await this.repo.requestRefund(staff, where.caseId, { intentId: id, amount: amount as number, reason: reason as string,
      idempotencyKey: (idempotencyKey as string).toLowerCase(), requestDigest: refundDigest(id, amount as number, reason as string), approvalAbove: this.refundApprovalAbove });
    if (r.state === 'approved') await this.sendApprovedRefunds(r.id);
    return { created: r.created, refund: await this.staffRefund(staff, where.caseId, r.id) };
  }

  /** P8-F3. A second member of staff approves or rejects a refund awaiting approval (Cedar `payment:refund-approve`; four eyes). */
  async decideRefund(staff: StaffCaller, refundId: string, body: { decision?: unknown }): Promise<RefundView> {
    if (!UUID.test(refundId)) throw new PaymentsError('not-found', 'refund not found');
    if (body.decision !== 'approve' && body.decision !== 'reject') invalid('decision: approve or reject');
    const id = refundId.toLowerCase();
    const where = await this.repo.staffCaseOf(staff, 'refund', id);
    if (!where || !where.requestedBy) throw new PaymentsError('not-found', 'refund not found');
    await this.staffCase(staff, where.caseId, 'payment:refund-approve', where.requestedBy);
    const d = await this.repo.decideRefund(staff, where.caseId, id, body.decision === 'approve');
    if (d.state === 'approved') await this.sendApprovedRefunds(id);
    return this.staffRefund(staff, where.caseId, id);
  }

  private async staffRefund(staff: StaffCaller, caseId: string, refundId: string): Promise<RefundView> {
    const r = await this.repo.refund(staff, caseId, refundId);
    if (!r) throw new PaymentsError('not-found', 'refund not found');
    const found = await this.repo.caseIntents(staff, caseId);
    const receipts = found.find((a) => a.intent.id === r.intentId)?.receipts ?? [];
    return this.refundView(r, receipts, staff, false);
  }

  /**
   * Sends approved refunds to the provider (one, after the request that approved it; or a batch, from the module's
   * timer, for those whose sending failed). The provider makes one refund per refund id, so a refund sent twice is made
   * once. Refused by the provider: the refund fails and the payment is back where it was. No answer: tried again later.
   */
  async sendApprovedRefunds(refundId: string | null = null): Promise<number> {
    const provider = this.provider.id;
    let sent = 0;
    for (const r of await this.repo.refundsToSend(refundId, REFUND_SEND_BATCH)) {
      if (r.provider !== provider) continue;
      try {
        const out = await this.provider.refund({ providerRef: r.providerRef, amount: r.amount, currency: r.currency, refundId: r.refundId, correlationId: randomUUID() });
        await this.repo.refundSent(r.refundId, out.providerRefundRef);
        refundMetrics.sent(provider, 'sent');
        sent += 1;
      } catch (e) {
        if (e instanceof PaymentRequestRejected) {
          await this.repo.refundRefused(r.refundId);
          refundMetrics.sent(provider, 'refused');
          this.log.warn(`refund ${r.refundId} refused by provider ${provider}`);
        } else {
          refundMetrics.sent(provider, 'unavailable');
          this.log.warn(`refund ${r.refundId} not sent to provider ${provider}: ${e instanceof Error ? e.name : 'error'}`);
        }
      }
    }
    return sent;
  }

  /**
   * P8-F2 (week 4). A receipt: the payer's own, or, for staff, one of a case they may read the payments of (Cedar
   * `payment:view`). Anything else → not found.
   */
  async receipt(caller: Caller | StaffCaller, receiptId: string): Promise<ReceiptView> {
    if (!UUID.test(receiptId)) throw new PaymentsError('not-found', 'receipt not found');
    const id = receiptId.toLowerCase();
    let authorised = '';
    if (isStaff(caller)) {
      const where = await this.repo.staffCaseOf(caller, 'receipt', id);
      if (!where) throw new PaymentsError('not-found', 'receipt not found');
      await this.staffCase(caller, where.caseId, 'payment:view');
      authorised = where.caseId;
    } else if (caller.tenantId) {
      throw new PaymentsError('forbidden', 'a member of staff reads receipts as staff');
    }
    const r = await this.repo.receipt(caller, authorised, id);
    if (!r) throw new PaymentsError('not-found', 'receipt not found');
    return this.receiptView(r);
  }

  /** The caller's receipts, newest first (citizens). */
  async myReceipts(caller: Caller): Promise<ReceiptView[]> {
    if (caller.tenantId) throw new PaymentsError('forbidden', 'receipts of a citizen');
    return (await this.repo.myReceipts(caller, 100)).map((r) => this.receiptView(r));
  }

  /**
   * Week 4 (P8-F2): the claims of a receipt as a wallet credential (receipt-claims.ts), read as its payer under row-level
   * security; null when there is no such receipt or the person is not its payer. Claims a receipt does not have (the
   * refund's reference on a payment's receipt) are left out.
   */
  async receiptClaims(personId: string, receiptId: string): Promise<Record<string, unknown> | null> {
    if (!UUID.test(personId) || !UUID.test(receiptId)) return null;
    const r = await this.repo.receipt({ personId, tenantId: null }, '', receiptId.toLowerCase());
    if (!r || r.payerId !== personId) return null;
    return {
      receipt_id: r.id, receipt_number: Number(r.number), receipt_kind: r.kind,
      amount: Number(r.amount), currency: r.currency, currency_minor_units: this.pack.pack.currency.minorUnits,
      fee_code: r.feeCode, case_type: r.caseType, payment_reference: r.intentReference,
      ...(r.refundReference ? { refund_reference: r.refundReference } : {}),
      ...(r.refersTo ? { refers_to_receipt: r.refersTo } : {}),
      second_charge: r.secondCharge, money_moved_at: r.movedAt.toISOString(), receipt_issued_at: r.issuedAt.toISOString(),
      simulated: r.mode === 'simulated', prototype: true,
    };
  }

  private batchView(b: BatchRow): ReconciliationBatchView {
    return {
      id: b.id, provider: b.provider, simulated: b.mode === 'simulated', settlementDate: b.settlementDate, timeZone: b.timeZone, currency: b.currency,
      minorUnits: this.pack.pack.currency.minorUnits, state: b.state, source: b.source, requestedBy: b.requestedBy, current: b.current,
      createdAt: b.createdAt.toISOString(), fileDigest: b.fileDigest, lineCount: b.lineCount,
      payments: { expected: b.paymentsExpected, expectedAmount: Number(b.paymentsExpectedAmount), found: b.paymentsFound, foundAmount: Number(b.paymentsFoundAmount) },
      refunds: { expected: b.refundsExpected, expectedAmount: Number(b.refundsExpectedAmount), found: b.refundsFound, foundAmount: Number(b.refundsFoundAmount) },
      differences: b.differenceCount, openDifferences: b.openCount,
    };
  }

  private reportView(b: BatchRow, d: DifferenceRow[]): ReconciliationReportView {
    return {
      ...this.batchView(b),
      differenceList: d.map((x) => ({
        seq: x.seq, kind: x.kind, resolution: x.resolution, line: x.lineSeq, intentId: x.intentId, intentReference: x.intentReference, refundId: x.refundId,
        refundReference: x.refundReference, providerRef: x.providerRef,
        expected: x.expectedAmount !== null && x.expectedCurrency ? { amount: Number(x.expectedAmount), currency: x.expectedCurrency } : null,
        found: x.foundAmount !== null && x.foundCurrency ? { amount: Number(x.foundAmount), currency: x.foundCurrency } : null, outcome: x.outcome,
      })),
    };
  }

  /**
   * Week 5: the institution's finance staff, by Cedar (reconciliation:view or :run) on their own institution's ledger;
   * week 6: its payment alerts (payment-alerts:view). Anyone else is refused (403): the ledger's existence is no secret,
   * its content is.
   */
  private finance(staff: StaffCaller, action: LedgerAction): void {
    const facts = { id: staff.personId, tenant: staff.tenantId, memberOf: staff.units, supervises: staff.supervised, actors: staff.actors };
    if (!this.policy.reconciliationDecision({ action, staff: facts, tenant: staff.tenantId }).allowed) {
      throw new PaymentsError('forbidden', 'the institution\'s finance records are for its finance staff');
    }
  }

  /** A range of days at the provider (YYYY-MM-DD, at most 92 days apart); by default the last 31 days, today included. */
  private days(q: { from?: unknown; to?: unknown }, now: Date): { from: string; to: string } {
    // Each day is checked before it is used: an impossible one (2026-13-01) would otherwise throw on the way (500).
    const to = q.to === undefined ? dayIn(this.provider.settlementTimeZone, now) : q.to;
    if (!isDay(to)) invalid('from and to: days as YYYY-MM-DD');
    const from = q.from === undefined ? addDays(to as string, -30) : q.from;
    if (!isDay(from)) invalid('from and to: days as YYYY-MM-DD');
    const span = (Date.parse(to as string) - Date.parse(from as string)) / 86_400_000;
    if (span < 0 || span > 92) invalid('from is on or before to, at most 92 days apart');
    return { from: from as string, to: to as string };
  }

  /**
   * P8-D4 (week 5). Reconciles one institution's day: the provider's settlement file for the institution's merchant
   * account and that day, matched with CIVORA's record (migration 1767398400000). The provider's word that was missing
   * and agrees is applied (with its receipt and notifications, as after a webhook); the rest is listed for a person. A
   * success that closed other attempts closes their pages at the provider too. The schedule reconciles a day once.
   */
  async reconcileDay(tenantId: string, day: string, source: 'schedule' | 'staff', requestedBy: string | null): Promise<ReconcileResult> {
    const provider = this.provider.id;
    let lines;
    try {
      lines = await this.provider.settlement(day, this.provider.merchant(tenantId));
    } catch (e) {
      reconciliationMetrics.run(provider, source, 'unavailable');
      this.log.warn(`settlement of ${day} not given by provider ${provider}: ${e instanceof Error ? e.name : 'error'}`);
      throw new PaymentsError('unavailable', 'the provider did not give its settlement; try again later');
    }
    let r: ReconcileResult;
    try {
      r = await this.repo.reconcile({ tenantId, provider, mode: this.provider.mode, day, timeZone: this.provider.settlementTimeZone,
        currency: this.pack.pack.currency.code, lines, digest: settlementDigest(lines), source, requestedBy });
    } catch (e) {
      reconciliationMetrics.run(provider, source, 'failed');
      // The day was checked before: what the database refuses is the provider's file (a line not of that day, a card
      // number's shape, an amount that is not one). Nothing is written; alerted on (failed runs).
      if (e instanceof PaymentsError && e.kind === 'invalid') {
        this.log.error(`settlement of ${day} from provider ${provider} refused: ${e.message}`);
        throw new PaymentsError('provider-refused', 'the provider\'s settlement file was refused; nothing was reconciled');
      }
      throw e;
    }
    reconciliationMetrics.run(provider, source, r.outcome === 'already-done' ? 'already-done' : r.state, r.outcome === 'reconciled' ? r.kinds : {});
    await this.closeAtProvider(r.cancelled);
    return r;
  }

  /**
   * The schedule (the module's timer; PAYMENTS_RECONCILIATION_CHECK_SECONDS): every institution with payments at the
   * provider, each day of the last RECONCILE_SCHEDULE_DAYS that ended at least `readyAfterSeconds` ago in the provider's
   * time zone (its file is complete by then) and that the schedule has not reconciled. Returns the batches made.
   */
  async reconcileDue(readyAfterSeconds: number, now = new Date()): Promise<number> {
    const tz = this.provider.settlementTimeZone;
    const today = dayIn(tz, now);
    let made = 0;
    for (let back = RECONCILE_SCHEDULE_DAYS; back >= 1; back--) {
      const day = addDays(today, -back);
      if (dayEnd(tz, day).getTime() + readyAfterSeconds * 1000 > now.getTime()) continue;
      for (const tenant of await this.repo.reconciliationDue(this.provider.id, day, tz)) {
        try {
          if ((await this.reconcileDay(tenant, day, 'schedule', null)).outcome === 'reconciled') made += 1;
        } catch (e) {
          this.log.warn(`reconciliation of ${day} not done: ${e instanceof Error ? e.name : 'error'}`);
        }
      }
    }
    reconciliationMetrics.round(this.provider.id, now);
    return made;
  }

  /** P8-API4. The institution's reconciliation batches of a range of days (at most 92), newest day first (finance staff). */
  async reconciliationBatches(staff: StaffCaller, q: { from?: unknown; to?: unknown }, now = new Date()): Promise<ReconciliationBatchView[]> {
    this.finance(staff, 'reconciliation:view');
    const { from, to } = this.days(q, now);
    return (await this.repo.batches(staff, staff.tenantId, from, to, 1000)).map((b) => this.batchView(b));
  }

  /** P8-API4. One batch and its report of differences (finance staff); another institution's → not found. */
  async reconciliationReport(staff: StaffCaller, id: string): Promise<ReconciliationReportView> {
    this.finance(staff, 'reconciliation:view');
    if (!UUID.test(id)) throw new PaymentsError('not-found', 'reconciliation not found');
    const r = await this.repo.batch(staff, staff.tenantId, id.toLowerCase());
    if (!r) throw new PaymentsError('not-found', 'reconciliation not found');
    return this.reportView(r.batch, r.differences);
  }

  /**
   * P8-API4. Finance staff reconcile a day again (Cedar reconciliation:run): after settling a difference with the
   * provider, or for a day the schedule did not reach. A day that has ended at the provider, in the last
   * RECONCILE_STAFF_DAYS days, or today so far. A new batch; the latest of a day is the current one.
   */
  async runReconciliation(staff: StaffCaller, body: { day?: unknown }, now = new Date()): Promise<ReconciliationRunView> {
    this.finance(staff, 'reconciliation:run');
    const { day } = body;
    const today = dayIn(this.provider.settlementTimeZone, now);
    if (!isDay(day)) invalid('day: a day as YYYY-MM-DD');
    if ((day as string) > today || (day as string) < addDays(today, -RECONCILE_STAFF_DAYS)) {
      invalid(`day: today or one of the last ${RECONCILE_STAFF_DAYS} days at the provider`);
    }
    const r = await this.reconcileDay(staff.tenantId, day as string, 'staff', staff.personId);
    const report = await this.repo.batch(staff, staff.tenantId, r.batchId);
    if (!report) throw new PaymentsError('not-found', 'reconciliation not found');
    return { outcome: r.outcome, batch: this.reportView(report.batch, report.differences) };
  }

  /**
   * Week 6 (self-review finding S8-1): payments are on in this instance. Each count an alert reads starts at 0 for the
   * provider, so that the alerts see the first event after a start (docs/phase-8/03 §1).
   */
  started(): void {
    paymentMetrics.start(this.provider.id);
  }

  /** P8-SEC4 (week 6). The fraud check is on: each rule's count starts at 0, so that the alerts see the first signal. */
  fraudCheckStarted(): void {
    fraudMetrics.start(this.provider.id);
  }

  /**
   * P8-SEC4 (week 6; docs/phase-8/01 §7). The fraud check (the module's timer; PAYMENTS_FRAUD_CHECK_SECONDS): records
   * the signals of the window that ends now (migration 1767571200000), counts them by rule and logs each one by its id,
   * rule, count and threshold, never the person. The thresholds are PROPOSED pending Q8-8. A signal blocks nothing:
   * finance staff read it (payment-alerts:view) and follow the runbook. Returns how many signals it recorded.
   */
  async fraudCheck(limits: FraudLimits, now = new Date()): Promise<number> {
    const provider = this.provider.id;
    const hits = await this.repo.fraudCheck(provider, now, limits);
    for (const h of hits) {
      fraudMetrics.signal(provider, h.rule);
      this.log.warn(`fraud signal ${h.signal}: ${h.rule} ${h.observed} above ${h.threshold} (PROPOSED) in ${limits.window} s, institution ${h.tenantId}`);
    }
    fraudMetrics.checked(provider, now);
    return hits.length;
  }

  /**
   * P8-SEC4. The institution's payment alerts recorded in a range of days at the provider (at most 92; by default the
   * last 31), newest first, at most 1000 (finance staff, Cedar payment-alerts:view).
   */
  async paymentAlerts(staff: StaffCaller, q: { from?: unknown; to?: unknown }, now = new Date()): Promise<PaymentAlertView[]> {
    this.finance(staff, 'payment-alerts:view');
    const { from, to } = this.days(q, now);
    const tz = this.provider.settlementTimeZone;
    const rows = await this.repo.fraudSignals(staff, staff.tenantId, dayEnd(tz, addDays(from, -1)), dayEnd(tz, to), 1000);
    return rows.map((r) => this.alertView(r));
  }

  private alertView(r: FraudSignalRow): PaymentAlertView {
    return {
      id: r.id, rule: r.rule, subject: r.rule.endsWith('-per-person') ? 'person' : 'institution', provider: r.provider,
      window: { start: r.windowStart.toISOString(), end: r.windowEnd.toISOString() }, observed: r.observed, threshold: r.threshold,
      thresholdProposed: true, createdAt: r.createdAt.toISOString(),
      payments: r.payments.map((p) => ({ intentId: p.intentId, reference: p.reference, caseId: p.caseId, state: p.state,
        startedAt: new Date(p.startedAt).toISOString() })),
    };
  }

  /** The caller's payments, newest first. */
  async mine(caller: Caller): Promise<IntentView[]> {
    return (await this.repo.mine(caller, 100)).map((i) => this.view(i));
  }

  async close(): Promise<void> {
    await this.repo.close();
  }
}
