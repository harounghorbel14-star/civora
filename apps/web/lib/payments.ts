import { LOCALES, type Lang } from './locales';

/**
 * Case fee payments in the web app (Phase 8 week 3; P8-F1, P8-F4; docs/phase-8/01 §3.3). The core decides who may
 * see and pay what; these helpers only read its answers defensively and format them. SIMULATED provider only
 * (founder decision P8-DEC1 (a)): no money moves, no card data reaches CIVORA.
 */

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The core's pattern for a fee code of the country pack. */
export const FEE_CODE = /^[A-Z][A-Z0-9-]{1,31}$/;

export type FeeStatus = 'unpaid' | 'in-progress' | 'declined' | 'paid' | 'refunded';
const FEE_STATUSES: readonly FeeStatus[] = ['unpaid', 'in-progress', 'declined', 'paid', 'refunded'];

/** States of a payment (doc phase-8/01 §2.2). */
export const INTENT_STATES = ['created', 'pending', 'succeeded', 'failed', 'cancelled', 'expired', 'duplicate', 'refund-pending', 'refunded', 'partially-refunded'] as const;
export type IntentState = (typeof INTENT_STATES)[number];
/** Kinds of event in a payment's history (week 4: a refund's, too). */
export const EVENT_KINDS = ['created', 'sent-to-provider', 'expired', 'succeeded', 'failed', 'cancelled', 'duplicate', 'amount-mismatch', 'no-change',
  'refund-requested', 'refund-approved', 'refund-rejected', 'refund-sent', 'refund-succeeded', 'refund-failed'] as const;
/** What the applicant is shown of a payment's history (the core sends no more to them; staff see every kind). */
const APPLICANT_KINDS = new Set(['created', 'succeeded', 'failed', 'cancelled', 'expired', 'duplicate', 'refund-succeeded', 'refund-failed']);
/** States of a refund (doc phase-8/01 §2.6). The payer sees one once the institution has approved it. */
export const REFUND_STATES = ['awaiting-approval', 'approved', 'pending', 'succeeded', 'failed', 'rejected'] as const;
export type RefundState = (typeof REFUND_STATES)[number];
/** Why an institution refunds: a second charge of a paid fee, or its own decision. */
export const REFUND_REASONS = ['second-charge', 'institution-decision'] as const;
export type RefundReason = (typeof REFUND_REASONS)[number];
/** Where an event came from, shown to staff only. */
export const EVENT_SOURCES = ['api', 'provider', 'reconciliation', 'staff', 'system'] as const;

export interface CaseFee {
  code: string; label: unknown; amount: number; status: FeeStatus;
  intentId: string | null; reference: string | null; paidAt: string | null; canPay: boolean;
  /** Week 4: what was refunded of the fee's payment, and its receipt. */
  refundedAmount: number; receiptId: string | null;
}
export interface PaymentEvent { at: string; intentId: string; reference: string; feeCode: string; kind: string; state: string; source: string | null }

/** Week 4 (P8-F3): a refund. Staff also see who asked and decided, and whether they may decide it now. */
export interface Refund {
  id: string; reference: string; intentId: string; amount: number; reason: RefundReason; state: RefundState; needsApproval: boolean;
  requestedAt: string; decidedAt: string | null; settledAt: string | null; receiptId: string | null;
  requestedByMe: boolean; canDecide: boolean;
}
/** Week 4: a charge the provider made for the case (a fee's payment or a second charge), its receipt and its refunds. */
export interface CaseCharge {
  intentId: string; reference: string; feeCode: string; amount: number; state: IntentState; secondCharge: boolean; refundedAmount: number;
  paidAt: string | null; receiptId: string | null; refunds: Refund[];
  /** Staff only: what is left to refund, and whether they may start a refund now. */
  refundable: number; canRefund: boolean;
}
export interface CasePayments {
  caseId: string; currency: string; minorUnits: number; simulated: boolean; fees: CaseFee[]; history: PaymentEvent[];
  charges: CaseCharge[];
  /** Staff only: refunds above this amount need a second member of staff (a PROPOSED DEFAULT pending Q8-5); null if not sent. */
  refundApprovalAbove: number | null;
}

/** Week 4 (P8-F2): a receipt. A PROTOTYPE whatever it says (its legal value is open: Q8-4), and simulated while the provider is. */
export interface Receipt {
  id: string; number: number; kind: 'payment' | 'refund'; intentId: string; intentReference: string; refundReference: string | null;
  refersTo: string | null; caseId: string; feeCode: string; feeLabel: unknown; amount: number; currency: string; minorUnits: number;
  simulated: boolean; secondCharge: boolean; movedAt: string; issuedAt: string;
}

export interface PaymentIntent {
  id: string; reference: string; caseId: string; feeCode: string; feeLabel: unknown;
  amount: number; currency: string; minorUnits: number; state: IntentState; simulated: boolean;
  redirectUrl: string | null; expiresAt: string; paidAt: string | null; createdAt: string;
  events: { at: string; kind: string; state: string }[];
  /** Week 4: a second charge of a paid fee (owed back), what has been refunded, the receipt, and the approved refunds. */
  secondCharge: boolean; refundedAmount: number; receiptId: string | null; refunds: Refund[];
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const iso = (v: unknown): string | null => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v : null);
const money = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null);
const CURRENCY = /^[A-Z]{3}$/;
const REFERENCE = /^[A-Z0-9-]{4,40}$/;
const uuid = (v: unknown): string | null => (typeof v === 'string' && UUID.test(v) ? v : null);
const minorUnitsOf = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 4 ? v : null);

/** A refund in an answer of the core, or null when it is not the expected shape. */
export function refundOf(r: unknown): Refund | null {
  if (!isObj(r)) return null;
  const id = uuid(r.id), intentId = uuid(r.intentId), reference = str(r.reference), amount = money(r.amount), requestedAt = iso(r.requestedAt);
  const reason = str(r.reason), state = str(r.state);
  if (!id || !intentId || !reference || !REFERENCE.test(reference) || amount === null || amount === 0 || !requestedAt) return null;
  if (!reason || !(REFUND_REASONS as readonly string[]).includes(reason) || !state || !(REFUND_STATES as readonly string[]).includes(state)) return null;
  return {
    id, reference, intentId, amount, reason: reason as RefundReason, state: state as RefundState, needsApproval: r.needsApproval === true,
    requestedAt, decidedAt: iso(r.decidedAt), settledAt: iso(r.settledAt), receiptId: uuid(r.receiptId),
    requestedByMe: r.requestedByMe === true, canDecide: r.canDecide === true,
  };
}
const refundsOf = (v: unknown): Refund[] => (Array.isArray(v) ? v.map(refundOf).filter((r): r is Refund => r !== null) : []);

/** The core's GET /v1/receipts/{id}, or null when it is not the expected shape. */
export function receiptOf(body: unknown): Receipt | null {
  if (!isObj(body)) return null;
  const id = uuid(body.id), intentId = uuid(body.intentId), caseId = uuid(body.caseId), intentReference = str(body.intentReference);
  const feeCode = str(body.feeCode), amount = money(body.amount), currency = str(body.currency), minorUnits = minorUnitsOf(body.minorUnits);
  const movedAt = iso(body.movedAt), issuedAt = iso(body.issuedAt), n = body.number, kind = str(body.kind);
  if (!id || !intentId || !caseId || !intentReference || !REFERENCE.test(intentReference) || !feeCode || !FEE_CODE.test(feeCode)) return null;
  if (amount === null || !currency || !CURRENCY.test(currency) || minorUnits === null || !movedAt || !issuedAt) return null;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1 || (kind !== 'payment' && kind !== 'refund')) return null;
  const refundReference = str(body.refundReference);
  if (kind === 'refund' && !(refundReference && REFERENCE.test(refundReference))) return null;
  return {
    id, number: n, kind, intentId, intentReference, refundReference: kind === 'refund' ? refundReference : null,
    refersTo: uuid(body.refersTo), caseId, feeCode, feeLabel: isObj(body.fee) ? body.fee.label : null, amount, currency, minorUnits,
    // Shown as simulated unless the core says otherwise, never the other way round.
    simulated: body.simulated !== false, secondCharge: body.secondCharge === true, movedAt, issuedAt,
  };
}

/** The core's GET /v1/me/receipts: the receipts it sends in the expected shape (others are left out). */
export function receiptsOf(body: unknown): Receipt[] {
  return Array.isArray(body) ? body.map(receiptOf).filter((r): r is Receipt => r !== null) : [];
}

/** The wallet's configuration of the receipt credential (vct urn:civora:tn:synthetic:payment-receipt:1; core receipt-claims.ts). */
export const RECEIPT_CREDENTIAL_CONFIGURATION = 'payment-receipt-1';

/** The number a receipt is shown with, e.g. "000042" (numbers are gap-free per institution). */
export const receiptNumber = (n: number): string => String(n).padStart(6, '0');

/** The core's GET /v1/cases/{id}/payments, or null when it is not the expected shape. */
export function casePaymentsOf(body: unknown): CasePayments | null {
  if (!isObj(body) || !UUID.test(str(body.caseId) ?? '') || !CURRENCY.test(str(body.currency) ?? '')) return null;
  const minorUnits = body.minorUnits;
  if (typeof minorUnits !== 'number' || !Number.isInteger(minorUnits) || minorUnits < 0 || minorUnits > 4) return null;
  if (!Array.isArray(body.fees) || !Array.isArray(body.history)) return null;
  const fees: CaseFee[] = [];
  for (const f of body.fees) {
    if (!isObj(f)) continue;
    const code = str(f.code), amount = money(f.amount), status = str(f.status) as FeeStatus | null;
    if (!code || !FEE_CODE.test(code) || amount === null || !status || !FEE_STATUSES.includes(status)) continue;
    const intentId = str(f.intentId);
    const reference = str(f.reference);
    fees.push({
      code, label: f.label, amount, status,
      intentId: intentId && UUID.test(intentId) ? intentId : null,
      reference: reference && REFERENCE.test(reference) ? reference : null,
      paidAt: iso(f.paidAt), canPay: f.canPay === true,
      refundedAmount: money(f.refundedAmount) ?? 0, receiptId: uuid(f.receiptId),
    });
  }
  const history: PaymentEvent[] = [];
  for (const e of body.history) {
    if (!isObj(e)) continue;
    const at = iso(e.at), intentId = str(e.intentId), reference = str(e.reference), feeCode = str(e.feeCode), kind = str(e.kind), state = str(e.state);
    if (!at || !intentId || !UUID.test(intentId) || !reference || !REFERENCE.test(reference) || !feeCode || !kind || !state) continue;
    if (!(EVENT_KINDS as readonly string[]).includes(kind) || !(INTENT_STATES as readonly string[]).includes(state)) continue;
    const source = str(e.source);
    history.push({ at, intentId, reference, feeCode, kind, state, source: source && (EVENT_SOURCES as readonly string[]).includes(source) ? source : null });
  }
  const charges: CaseCharge[] = [];
  for (const c of Array.isArray(body.charges) ? body.charges : []) {
    if (!isObj(c)) continue;
    const intentId = uuid(c.intentId), reference = str(c.reference), feeCode = str(c.feeCode), amount = money(c.amount), state = str(c.state);
    if (!intentId || !reference || !REFERENCE.test(reference) || !feeCode || !FEE_CODE.test(feeCode) || amount === null) continue;
    if (!state || !(INTENT_STATES as readonly string[]).includes(state)) continue;
    const refundable = money(c.refundable) ?? 0;
    charges.push({
      intentId, reference, feeCode, amount, state: state as IntentState, secondCharge: c.secondCharge === true,
      refundedAmount: money(c.refundedAmount) ?? 0, paidAt: iso(c.paidAt), receiptId: uuid(c.receiptId), refunds: refundsOf(c.refunds),
      refundable: Math.min(refundable, amount), canRefund: c.canRefund === true && refundable > 0,
    });
  }
  return {
    caseId: body.caseId as string, currency: body.currency as string, minorUnits, simulated: body.simulated === true, fees, history, charges,
    refundApprovalAbove: money(body.refundApprovalAbove),
  };
}

/** The core's answer about one payment (POST /v1/payment-intents, GET /v1/payment-intents/{id}), or null. */
export function intentOf(body: unknown): PaymentIntent | null {
  if (!isObj(body)) return null;
  const id = str(body.id), reference = str(body.reference), caseId = str(body.caseId), feeCode = str(body.feeCode), state = str(body.state);
  const amount = money(body.amount), currency = str(body.currency), minorUnits = body.minorUnits;
  if (!id || !UUID.test(id) || !reference || !REFERENCE.test(reference) || !caseId || !UUID.test(caseId) || !feeCode || !FEE_CODE.test(feeCode)) return null;
  if (amount === null || !currency || !CURRENCY.test(currency) || typeof minorUnits !== 'number' || !Number.isInteger(minorUnits) || minorUnits < 0 || minorUnits > 4) return null;
  if (!state || !(INTENT_STATES as readonly string[]).includes(state)) return null;
  const createdAt = iso(body.createdAt), expiresAt = iso(body.expiresAt);
  if (!createdAt || !expiresAt) return null;
  const events = Array.isArray(body.events)
    ? body.events.filter(isObj).map((e) => ({ at: iso(e.at), kind: str(e.kind), state: str(e.state) }))
      .filter((e): e is { at: string; kind: string; state: string } => !!e.at && !!e.kind && APPLICANT_KINDS.has(e.kind) && !!e.state && (INTENT_STATES as readonly string[]).includes(e.state))
    : [];
  return {
    id, reference, caseId, feeCode, feeLabel: isObj(body.fee) ? body.fee.label : null,
    amount, currency, minorUnits, state: state as IntentState, simulated: body.simulated === true,
    redirectUrl: str(body.redirectUrl), expiresAt, paidAt: iso(body.paidAt), createdAt, events,
    secondCharge: body.secondCharge === true, refundedAmount: money(body.refundedAmount) ?? 0, receiptId: uuid(body.receiptId),
    refunds: refundsOf(body.refunds),
  };
}

/** An amount in minor units (millimes for TND), in the page's language, e.g. "TND 2.500" or "2,500 DT". */
export function formatMoney(amount: number, currency: string, minorUnits: number, lang: Lang): string {
  const f = new Intl.NumberFormat(LOCALES[lang], { style: 'currency', currency, minimumFractionDigits: minorUnits, maximumFractionDigits: minorUnits });
  return f.format(amount / 10 ** minorUnits);
}

/**
 * The provider's page to send the citizen to, only when it is at one of the origins this deployment was configured
 * with (PAYMENT_PAGE_ORIGINS): never an address taken from an answer without that check (no open redirect).
 */
export function providerPage(url: unknown, allowedOrigins: readonly string[]): string | null {
  if (typeof url !== 'string' || url.length > 2048) return null;
  let u: URL;
  try { u = new URL(url); } catch { return null; }
  if (u.username || u.password || (u.protocol !== 'https:' && u.protocol !== 'http:')) return null;
  return allowedOrigins.includes(u.origin) ? u.href : null;
}

/** The notice after a refused payment start, from the core's status and its fixed problem code. */
export function paymentNotice(status: number, body: unknown): string {
  const code = isObj(body) ? str(body.code) : null;
  if (status === 409 && code === 'payment-open') return 'paymentOpen';
  if (status === 409 && code === 'fee-already-paid') return 'paymentAlreadyPaid';
  if (status === 409 && code === 'payment-under-review') return 'paymentUnderReview';
  if (status === 409) return 'paymentConflict';
  if (status === 503 || status === 502 || status === 504) return 'paymentUnavailable';
  if (status === 429) return 'paymentTooMany';
  return 'paymentRefused';
}

/**
 * An amount typed by a member of staff ("2.5", "2,500", "2", or with Arabic-Indic digits "٢٫٥") in minor units, or null
 * when it is not a positive amount with at most `minorUnits` decimals. Never through floating point: "0.1" is 100
 * millimes exactly. No thousands separators: "2,500" is two dinars five hundred millimes, as the form shows it.
 */
export function parseAmount(input: unknown, minorUnits: number): number | null {
  if (typeof input !== 'string' || input.length > 40) return null;
  const s = input.trim().replace(/[\u00a0\u202f ]/g, '')
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[\u06f0-\u06f9]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/\u066b/g, '.');
  const m = /^(\d{1,12})(?:[.,](\d+))?$/.exec(s);
  if (!m) return null;
  const frac = m[2] ?? '';
  if (frac.length > minorUnits) return null;
  const n = Number(m[1]) * 10 ** minorUnits + Number(frac.padEnd(minorUnits, '0') || '0');
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** The notice after a refund request or decision the core refused, from its status and its fixed problem code (Workspace). */
export function refundNotice(status: number, body: unknown): string {
  const code = isObj(body) ? str(body.code) : null;
  if (status === 409 && code === 'refund-open') return 'refundOpen';
  if (status === 422 && code === 'refund-above-remaining') return 'refundAboveRemaining';
  if (status === 422 && code === 'idempotency-key-reused') return 'refundConflict';
  if (status === 409) return 'refundConflict';
  if (status === 403) return 'wsRefused';
  if (status === 404) return 'wsNotFound';
  if (status === 503 || status === 502 || status === 504) return 'paymentUnavailable';
  return 'refundRefused';
}

/** Message keys (pay.*) for a fee's status, a payment's state, an event and its source. */
export const feeStatusKey = (s: FeeStatus): string => `pay.fee.${s}`;
export const intentStateKey = (s: string): string => ((INTENT_STATES as readonly string[]).includes(s) ? `pay.state.${s}` : 'pay.state.unknown');
export const eventKey = (k: string): string => ((EVENT_KINDS as readonly string[]).includes(k) ? `pay.event.${k}` : 'pay.event.unknown');
export const sourceKey = (s: string | null): string => (s ? `pay.source.${s}` : 'pay.source.unknown');
export const refundStateKey = (s: RefundState): string => `pay.refund.state.${s}`;
export const refundReasonKey = (r: RefundReason): string => `pay.refund.reason.${r}`;

/** A payment still open at the provider: the citizen can go (back) to its page. */
export const isOpen = (s: IntentState): boolean => s === 'created' || s === 'pending';
