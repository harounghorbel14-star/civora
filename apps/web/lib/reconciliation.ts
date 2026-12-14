import { LOCALES, type Lang } from './locales';
import { formatMoney } from './payments';

/**
 * Reconciliation with the payment provider in the Workspace (Phase 8 week 5; P8-D4, P8-API4; docs/phase-8/01 §6). The
 * institution's finance staff see each day's settlement file matched with CIVORA's payments and refunds, and the
 * differences a person must settle with the provider. The core decides who may see and run it (Cedar
 * reconciliation:view and :run, row-level security); these helpers only read its answers defensively. SIMULATED
 * provider only (founder decision P8-DEC1 (a)): the files are synthetic and no money moves.
 */

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const CURRENCY = /^[A-Z]{3}$/;
const REFERENCE = /^[A-Z0-9-]{4,40}$/;
/** A provider's reference as the database keeps it (letters, digits, _ and -), never a card number's shape; shown as text only. */
const PROVIDER_REF = /^[A-Za-z0-9_-]{1,128}$/;
const CARD_SHAPE = /^[0-9]{13,19}$/;
const PROVIDER = /^[a-z][a-z0-9-]{1,31}$/;
const DIGEST = /^[0-9a-f]{64}$/;

/** Kinds of difference (migration 1767398400000; doc phase-8/01 §6). */
export const DIFFERENCE_KINDS = ['charge-without-intent', 'charge-not-recorded', 'charge-amount-differs', 'charge-without-line', 'refund-without-record',
  'refund-not-recorded', 'refund-amount-differs', 'refund-without-line', 'line-repeated'] as const;
export type DifferenceKind = (typeof DIFFERENCE_KINDS)[number];
/** How many days back staff may reconcile a day again (the core's RECONCILE_STAFF_DAYS). */
export const RECONCILE_STAFF_DAYS = 90;
/** The longest range of days the core lists at once. */
export const RANGE_DAYS = 92;

export interface Totals { expected: number; expectedAmount: number; found: number; foundAmount: number }
export interface ReconciliationBatch {
  id: string; provider: string; simulated: boolean; settlementDate: string; timeZone: string; currency: string; minorUnits: number;
  state: 'matched' | 'differences'; source: 'schedule' | 'staff'; current: boolean; createdAt: string;
  fileDigest: string; lineCount: number; payments: Totals; refunds: Totals; differences: number; openDifferences: number;
}
export interface ReconciliationDifference {
  seq: number; kind: DifferenceKind; resolution: 'open' | 'applied'; line: number | null; intentId: string | null; intentReference: string | null;
  refundId: string | null; refundReference: string | null; providerRef: string | null;
  expected: { amount: number; currency: string } | null; found: { amount: number; currency: string } | null;
  outcome: 'applied' | 'duplicate-payment' | null;
}
export interface ReconciliationReport extends ReconciliationBatch { differenceList: ReconciliationDifference[] }
export interface ReconciliationRun { outcome: 'reconciled' | 'already-done'; batch: ReconciliationReport }

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const iso = (v: unknown): string | null => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v : null);
const count = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null);
const uuid = (v: unknown): string | null => (typeof v === 'string' && UUID.test(v) ? v : null);
const ref = (v: unknown): string | null => (typeof v === 'string' && REFERENCE.test(v) ? v : null);
const amountOf = (v: unknown): { amount: number; currency: string } | null => {
  if (!isObj(v)) return null;
  const amount = count(v.amount), currency = str(v.currency);
  return amount !== null && currency && CURRENCY.test(currency) ? { amount, currency } : null;
};

/** A calendar day as YYYY-MM-DD, or null when it is not one (2026-02-30 is not). */
export function dayOf(v: unknown): string | null {
  if (typeof v !== 'string' || !DAY.test(v)) return null;
  const t = Date.parse(`${v}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === v ? v : null;
}
/** A calendar day `n` days after `day` (negative: before). */
export function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

/**
 * The range of days to ask the core for, from the page's query: both days, or neither (the core's default, the last 31
 * days). `null` when what was asked is not a range the core lists (a day that is not one, the wrong order, too long).
 */
export function rangeOf(from: unknown, to: unknown): { from: string; to: string } | 'default' | null {
  const empty = (v: unknown) => v === undefined || v === '';
  if (empty(from) && empty(to)) return 'default';
  const f = dayOf(from), t = dayOf(to);
  if (!f || !t) return null;
  const span = (Date.parse(t) - Date.parse(f)) / 86_400_000;
  return span >= 0 && span <= RANGE_DAYS ? { from: f, to: t } : null;
}

function totalsOf(v: unknown): Totals | null {
  if (!isObj(v)) return null;
  const expected = count(v.expected), expectedAmount = count(v.expectedAmount), found = count(v.found), foundAmount = count(v.foundAmount);
  return expected === null || expectedAmount === null || found === null || foundAmount === null ? null : { expected, expectedAmount, found, foundAmount };
}

/** A batch in an answer of the core, or null when it is not the expected shape. */
export function batchOf(b: unknown): ReconciliationBatch | null {
  if (!isObj(b)) return null;
  const id = uuid(b.id), provider = str(b.provider), settlementDate = dayOf(b.settlementDate), timeZone = str(b.timeZone), currency = str(b.currency);
  const minorUnits = b.minorUnits, state = b.state, source = b.source, createdAt = iso(b.createdAt), fileDigest = str(b.fileDigest);
  const lineCount = count(b.lineCount), payments = totalsOf(b.payments), refunds = totalsOf(b.refunds);
  const differences = count(b.differences), openDifferences = count(b.openDifferences);
  if (!id || !provider || !PROVIDER.test(provider) || !settlementDate || !timeZone || timeZone.length > 64 || !currency || !CURRENCY.test(currency)) return null;
  if (typeof minorUnits !== 'number' || !Number.isInteger(minorUnits) || minorUnits < 0 || minorUnits > 4) return null;
  if ((state !== 'matched' && state !== 'differences') || (source !== 'schedule' && source !== 'staff') || !createdAt) return null;
  if (!fileDigest || !DIGEST.test(fileDigest) || lineCount === null || !payments || !refunds || differences === null || openDifferences === null) return null;
  if (openDifferences > differences) return null;
  return {
    id, provider,
    // Shown as simulated unless the core says otherwise, never the other way round.
    simulated: b.simulated !== false, settlementDate, timeZone, currency, minorUnits, state, source, current: b.current === true, createdAt,
    fileDigest, lineCount, payments, refunds, differences, openDifferences,
  };
}

/** The core's GET /v1/admin/reconciliation: the batches in the expected shape (others left out), or null when it is no list. */
export function batchesOf(body: unknown): ReconciliationBatch[] | null {
  return Array.isArray(body) ? body.map(batchOf).filter((b): b is ReconciliationBatch => b !== null) : null;
}

/** A difference in a report, or null when it is not the expected shape. */
export function differenceOf(d: unknown): ReconciliationDifference | null {
  if (!isObj(d)) return null;
  const seq = count(d.seq), kind = str(d.kind), resolution = d.resolution;
  if (seq === null || seq < 1 || !kind || !(DIFFERENCE_KINDS as readonly string[]).includes(kind) || (resolution !== 'open' && resolution !== 'applied')) return null;
  const line = count(d.line), providerRef = str(d.providerRef);
  const outcome = d.outcome === 'applied' || d.outcome === 'duplicate-payment' ? d.outcome : null;
  return {
    seq, kind: kind as DifferenceKind, resolution, line: line !== null && line >= 1 ? line : null,
    intentId: uuid(d.intentId), intentReference: ref(d.intentReference), refundId: uuid(d.refundId), refundReference: ref(d.refundReference),
    providerRef: providerRef && PROVIDER_REF.test(providerRef) && !CARD_SHAPE.test(providerRef) ? providerRef : null,
    expected: amountOf(d.expected), found: amountOf(d.found),
    // An outcome only on a difference that was applied.
    outcome: resolution === 'applied' ? outcome : null,
  };
}

/** The core's GET /v1/admin/reconciliation/{id}, or null when it is not the expected shape. */
export function reportOf(body: unknown): ReconciliationReport | null {
  const batch = batchOf(body);
  if (!batch || !isObj(body) || !Array.isArray(body.differenceList)) return null;
  const differenceList = body.differenceList.map(differenceOf).filter((d): d is ReconciliationDifference => d !== null);
  return { ...batch, differenceList };
}

/** The core's POST /v1/admin/reconciliation, or null when it is not the expected shape. */
export function runOf(body: unknown): ReconciliationRun | null {
  if (!isObj(body) || (body.outcome !== 'reconciled' && body.outcome !== 'already-done')) return null;
  const batch = reportOf(body.batch);
  return batch ? { outcome: body.outcome, batch } : null;
}

/** The notice after a run: how it ended, from the run, or from the core's status when it refused. */
export function runNotice(run: ReconciliationRun | null, status: number): string {
  if (run) return run.outcome === 'already-done' ? 'reconAlreadyDone' : run.batch.state === 'matched' ? 'reconMatched' : 'reconDifferences';
  if (status === 400) return 'reconDay';
  if (status === 403) return 'reconNotAllowed';
  if (status === 502) return 'reconRefused';
  if (status === 503 || status === 504) return 'reconUnavailable';
  return 'wsUnavailable';
}

/** Message keys (recon.*) for a kind of difference, its resolution, its outcome, a batch's state and source. */
export const differenceKindKey = (k: DifferenceKind): string => `recon.kind.${k}`;
export const resolutionKey = (r: 'open' | 'applied'): string => `recon.resolution.${r}`;
export const outcomeKey = (o: 'applied' | 'duplicate-payment'): string => `recon.outcome.${o}`;
export const batchStateKey = (s: 'matched' | 'differences'): string => `recon.state.${s}`;
export const batchSourceKey = (s: 'schedule' | 'staff'): string => `recon.source.${s}`;

/** The first and last 8 characters of a digest, enough to tell two files apart on screen (the full one is in a title). */
export const shortDigest = (d: string): string => `${d.slice(0, 8)}…${d.slice(-8)}`;

/** A settlement day in the page's language, as a calendar day (no time zone moves it). */
export function dayLabel(day: string, lang: Lang): string {
  return new Intl.DateTimeFormat(LOCALES[lang], { dateStyle: 'long', timeZone: 'UTC' }).format(new Date(`${day}T00:00:00Z`));
}

/**
 * An amount of a report in the page's language. In the batch's currency, formatted with its minor units; in another
 * (a line whose currency differs), the minor units and the code as the file gave them, never divided by a guess.
 */
export function amountLabel(a: { amount: number; currency: string }, batch: { currency: string; minorUnits: number }, lang: Lang,
  t: { t: (key: string, params?: Record<string, string | number>) => string }): string {
  if (a.currency === batch.currency) return formatMoney(a.amount, a.currency, batch.minorUnits, lang);
  return t.t('recon.minorUnits', { amount: new Intl.NumberFormat(LOCALES[lang]).format(a.amount), currency: a.currency });
}
