import { formatDate } from '@civora/i18n';
import { UUID } from './cases';
import { LOCALES, type Lang } from './locales';

/**
 * Claims at social funds in the web app (Phase 9 weeks 1-2; P9-F1, P9-F3, P9-API1; docs/phase-9/02 and 05). The core
 * asks the fund and keeps what it said; these helpers only read its answers defensively and shape them for the pages.
 * SIMULATED fund only (registers S-01 to S-03 NOT STARTED): every claim shown is synthetic. The status and action
 * vocabularies are PROPOSED (Q9-5); anything outside them shows as "not recognised", never as raw text.
 */

export const CLAIM_STATUSES = ['received', 'under-review', 'action-needed', 'approved', 'paid', 'rejected'] as const;
export const CLAIM_ACTIONS = ['missing-document', 'contact-fund', 'confirm-bank-details'] as const;
/** Where CIVORA saw a status: when the claim was followed, a person's look, the scheduled read, the fund's callback. */
export const CHANGE_SOURCES = ['follow', 'refresh', 'read', 'callback'] as const;
/** The funds a person can choose. Only the SIMULATED fund exists (no fund is connected). */
export const FUNDS = ['sim-fund'] as const;

/** The same rules as the core's (services/core .../benefits.service.ts), so a typing slip is caught before the call. */
export const FUND = /^[a-z][a-z0-9-]{1,31}$/;
export const REFERENCE = /^[A-Za-z0-9][A-Za-z0-9/._-]{0,63}$/;
export const HOLDER_CHECK = /^[A-Za-z0-9]{4,32}$/;

const known = (list: readonly string[], v: string): boolean => list.includes(v);
export const claimStatusKey = (s: string): string => `claims.status.${known(CLAIM_STATUSES, s) ? s : 'unknown'}`;
export const claimActionKey = (a: string): string | null => (known(CLAIM_ACTIONS, a) ? `claims.action.${a}` : null);
export const changeSourceKey = (s: string): string => `claims.source.${known(CHANGE_SOURCES, s) ? s : 'refresh'}`;
export const fundKey = (f: string): string => `claims.fund.${known(FUNDS, f) ? f : 'other'}`;
/** A claim the fund has finished with: the scheduled read stops asking about it. */
export const isFinal = (s: string): boolean => s === 'paid' || s === 'rejected';

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const iso = (v: unknown): string | null => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v : null);
const money = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null);
const CURRENCY = /^[A-Z]{3}$/;

export interface ClaimStep { status: string; at: string }
export interface Claim {
  id: string; fund: string; claimReference: string; status: string; statusAt: string; history: ClaimStep[];
  amount: number | null; currency: string | null; action: string | null; checkedAt: string;
  stale: boolean; staleReason: 'not-found' | 'unavailable' | null; simulated: boolean; followedBy: 'holder' | 'agent';
}
export interface ClaimChange {
  status: string; statusAt: string; action: string | null; amount: number | null; currency: string | null; source: string; seenAt: string;
}
export interface ClaimDetail extends Claim { changes: ClaimChange[] }

function stepsOf(v: unknown): ClaimStep[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((s) => {
    const status = isObj(s) ? str(s.status) : null, at = isObj(s) ? iso(s.at) : null;
    return status && at ? [{ status, at }] : [];
  });
}

/** One claim as the core answered it, or null when the answer is not one. */
export function claimOf(body: unknown): Claim | null {
  if (!isObj(body)) return null;
  const id = str(body.id), fund = str(body.fund), ref = str(body.claimReference), status = str(body.status);
  const statusAt = iso(body.statusAt), checkedAt = iso(body.checkedAt);
  if (!id || !UUID.test(id) || !fund || !ref || !status || !statusAt || !checkedAt) return null;
  const currency = str(body.currency);
  const reason = str(body.staleReason);
  return {
    id, fund, claimReference: ref, status, statusAt, history: stepsOf(body.history),
    amount: money(body.amount), currency: currency && CURRENCY.test(currency) ? currency : null,
    action: str(body.action), checkedAt, stale: body.stale === true,
    staleReason: reason === 'not-found' || reason === 'unavailable' ? reason : null,
    // Anything but an explicit false reads as simulated: a page never presents a claim as real by default.
    simulated: body.simulated !== false, followedBy: body.followedBy === 'agent' ? 'agent' : 'holder',
  };
}

/** The claims the core listed, or null when the answer is not a list. */
export function claimsOf(body: unknown): Claim[] | null {
  return Array.isArray(body) ? body.map(claimOf).filter((c): c is Claim => c !== null) : null;
}

/** One claim with the changes CIVORA saw (P9-F1), or null. */
export function claimDetailOf(body: unknown): ClaimDetail | null {
  const c = claimOf(body);
  if (!c || !isObj(body)) return null;
  const changes = Array.isArray(body.changes) ? body.changes.flatMap((x): ClaimChange[] => {
    if (!isObj(x)) return [];
    const status = str(x.status), statusAt = iso(x.statusAt), source = str(x.source), seenAt = iso(x.seenAt);
    const currency = str(x.currency);
    return status && statusAt && source && seenAt
      ? [{ status, statusAt, source, seenAt, action: str(x.action), amount: money(x.amount), currency: currency && CURRENCY.test(currency) ? currency : null }]
      : [];
  }) : [];
  return { ...c, changes };
}

/** The cell's time zone (ADR-022), whatever the browser's or the server's. */
export const CELL_TIME_ZONE = 'Africa/Tunis';
/** An instant in the cell's zone, "7 Dec 2026, 09:30" in the reader's language, on a 24-hour clock as the notifications write it. */
export const claimTime = (iso: string, lang: Lang): string =>
  formatDate(new Date(iso), LOCALES[lang], { dateStyle: 'medium', timeStyle: 'short', hourCycle: 'h23' }, 'latn', CELL_TIME_ZONE);

/** The currency's minor units (3 for TND) as Intl knows them; 2 when it does not. */
function minorUnits(currency: string): number {
  try {
    return new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2;
  } catch {
    return 2;
  }
}

/** An amount in the currency's smallest unit (millimes for TND), in the page's language; null when there is none. */
export function claimAmount(amount: number | null, currency: string | null, lang: Lang): string | null {
  if (amount === null || !currency) return null;
  const d = minorUnits(currency);
  try {
    return new Intl.NumberFormat(LOCALES[lang], { style: 'currency', currency, minimumFractionDigits: d, maximumFractionDigits: d }).format(amount / 10 ** d);
  } catch {
    return null;
  }
}

/**
 * The core's path, for the principal when the person is acting under a mandate: the core checks that the mandate is
 * theirs and covers the action (benefits:read or benefits:submit), and writes each use in the mandate's log.
 */
export function claimsPath(path: string, mandateId?: string | null): string {
  if (!mandateId || !UUID.test(mandateId)) return path;
  return `${path}${path.includes('?') ? '&' : '?'}${new URLSearchParams({ mandate: mandateId })}`;
}

/** The notice after following a claim or stopping, from the core's status and fixed problem code; never its text. */
export function claimNotice(status: number, body: unknown, ok: 'claimFollowed' | 'claimStopped'): string {
  if (status === 201) return ok;
  if (status === 200) return ok === 'claimFollowed' ? 'claimAlreadyFollowed' : ok;
  if (status === 204) return ok;
  const code = isObj(body) ? str(body.code) : null;
  if (status === 404) return 'claimNotFound';
  if (status === 429 || code === 'too-many-attempts') return 'claimTooManyAttempts';
  if (status === 409 || code === 'too-many-claims') return 'claimTooMany';
  if (status === 400) return 'claimInvalid';
  if (status === 403) return 'claimRefused';
  return 'claimUnavailable';
}
