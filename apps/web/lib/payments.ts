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
/** Kinds of event in a payment's history. */
export const EVENT_KINDS = ['created', 'sent-to-provider', 'expired', 'succeeded', 'failed', 'cancelled', 'duplicate', 'amount-mismatch', 'no-change'] as const;
/** What the applicant is shown of a payment's history (the core sends no more to them; staff see every kind). */
const APPLICANT_KINDS = new Set(['created', 'succeeded', 'failed', 'cancelled', 'expired', 'duplicate']);
/** Where an event came from, shown to staff only. */
export const EVENT_SOURCES = ['api', 'provider', 'reconciliation', 'staff', 'system'] as const;

export interface CaseFee {
  code: string; label: unknown; amount: number; status: FeeStatus;
  intentId: string | null; reference: string | null; paidAt: string | null; canPay: boolean;
}
export interface PaymentEvent { at: string; intentId: string; reference: string; feeCode: string; kind: string; state: string; source: string | null }
export interface CasePayments { caseId: string; currency: string; minorUnits: number; simulated: boolean; fees: CaseFee[]; history: PaymentEvent[] }

export interface PaymentIntent {
  id: string; reference: string; caseId: string; feeCode: string; feeLabel: unknown;
  amount: number; currency: string; minorUnits: number; state: IntentState; simulated: boolean;
  redirectUrl: string | null; expiresAt: string; paidAt: string | null; createdAt: string;
  events: { at: string; kind: string; state: string }[];
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const iso = (v: unknown): string | null => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v : null);
const money = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null);
const CURRENCY = /^[A-Z]{3}$/;
const REFERENCE = /^[A-Z0-9-]{4,40}$/;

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
  return { caseId: body.caseId as string, currency: body.currency as string, minorUnits, simulated: body.simulated === true, fees, history };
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

/** Message keys (pay.*) for a fee's status, a payment's state, an event and its source. */
export const feeStatusKey = (s: FeeStatus): string => `pay.fee.${s}`;
export const intentStateKey = (s: string): string => ((INTENT_STATES as readonly string[]).includes(s) ? `pay.state.${s}` : 'pay.state.unknown');
export const eventKey = (k: string): string => ((EVENT_KINDS as readonly string[]).includes(k) ? `pay.event.${k}` : 'pay.event.unknown');
export const sourceKey = (s: string | null): string => (s ? `pay.source.${s}` : 'pay.source.unknown');

/** A payment still open at the provider: the citizen can go (back) to its page. */
export const isOpen = (s: IntentState): boolean => s === 'created' || s === 'pending';
