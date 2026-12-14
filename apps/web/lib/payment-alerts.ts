import { INTENT_STATES, type IntentState } from './payments';
import { UUID } from './reconciliation';

/**
 * Payment alerts in the Workspace (Phase 8 week 6; P8-SEC4; docs/phase-8/01 §7). A system check records a signal when
 * payment attempts or declines go above a threshold in a window, for one payer or for the institution. The institution's
 * finance staff see its signals and the payments that made each one, by reference and case only: never the payer. The
 * core decides who may see them (Cedar payment-alerts:view, row-level security); these helpers only read its answers
 * defensively. The thresholds are PROPOSED defaults until the founder decides Q8-8. SIMULATED provider only (P8-DEC1 (a)).
 */

/** The rules of the fraud check (migration 1767571200000). */
export const FRAUD_RULES = ['attempts-per-person', 'declines-per-person', 'attempts-per-institution', 'declines-per-institution'] as const;
export type FraudRule = (typeof FRAUD_RULES)[number];
/** The most payments the core keeps with a signal (the latest ones). */
export const PAYMENTS_KEPT = 50;

const REFERENCE = /^[A-Z0-9-]{4,40}$/;
/** A reference never has a card number's shape (CIVORA's are PAY-…); one that has is not shown. */
const CARD_SHAPE = /^[0-9]{13,19}$/;
const PROVIDER = /^[a-z][a-z0-9-]{1,31}$/;

export interface AlertPayment { intentId: string; reference: string; caseId: string; state: IntentState; startedAt: string }
export interface PaymentAlert {
  id: string; rule: FraudRule; subject: 'person' | 'institution'; provider: string; window: { start: string; end: string };
  observed: number; threshold: number; thresholdProposed: boolean; createdAt: string; payments: AlertPayment[];
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const iso = (v: unknown): string | null => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v : null);
const positive = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 1 ? v : null);

/** A payment of an alert, or null when it is not the expected shape. */
export function alertPaymentOf(p: unknown): AlertPayment | null {
  if (!isObj(p)) return null;
  const { intentId, reference, caseId, state } = p;
  const startedAt = iso(p.startedAt);
  if (typeof intentId !== 'string' || !UUID.test(intentId) || typeof caseId !== 'string' || !UUID.test(caseId)) return null;
  if (typeof reference !== 'string' || !REFERENCE.test(reference) || CARD_SHAPE.test(reference) || !startedAt) return null;
  if (typeof state !== 'string' || !(INTENT_STATES as readonly string[]).includes(state)) return null;
  return { intentId, reference, caseId, state: state as IntentState, startedAt };
}

/** An alert in an answer of the core, or null when it is not the expected shape. */
export function alertOf(a: unknown): PaymentAlert | null {
  if (!isObj(a)) return null;
  const { id, rule, provider } = a;
  if (typeof id !== 'string' || !UUID.test(id) || typeof rule !== 'string' || !(FRAUD_RULES as readonly string[]).includes(rule)) return null;
  if (typeof provider !== 'string' || !PROVIDER.test(provider)) return null;
  const w = isObj(a.window) ? a.window : null;
  const start = w ? iso(w.start) : null, end = w ? iso(w.end) : null;
  if (!start || !end || Date.parse(start) >= Date.parse(end)) return null;
  const observed = positive(a.observed), threshold = positive(a.threshold), createdAt = iso(a.createdAt);
  // A signal is a count above its threshold (the database refuses any other).
  if (observed === null || threshold === null || observed <= threshold || !createdAt || !Array.isArray(a.payments)) return null;
  const subject = rule.endsWith('-per-person') ? 'person' : 'institution';
  // The subject follows from the rule; an answer that says otherwise is not trusted.
  if (a.subject !== subject) return null;
  const payments = a.payments.map(alertPaymentOf).filter((p): p is AlertPayment => p !== null);
  return {
    id, rule: rule as FraudRule, subject, provider, window: { start, end }, observed, threshold,
    // Shown as a proposed threshold unless the core says it was decided, never the other way round.
    thresholdProposed: a.thresholdProposed !== false, createdAt, payments,
  };
}

/** The core's GET /v1/admin/payment-alerts: the alerts in the expected shape (others left out), or null when it is no list. */
export function alertsOf(body: unknown): PaymentAlert[] | null {
  return Array.isArray(body) ? body.map(alertOf).filter((a): a is PaymentAlert => a !== null) : null;
}

/** Message keys (payAlerts.*) for a rule and a subject. */
export const ruleKey = (r: FraudRule): string => `payAlerts.rule.${r}`;
export const subjectKey = (s: 'person' | 'institution'): string => `payAlerts.subject.${s}`;

/** The window's length in whole minutes (the core's windows are 300 to 86400 seconds). */
export const windowMinutes = (w: { start: string; end: string }): number => Math.round((Date.parse(w.end) - Date.parse(w.start)) / 60_000);
